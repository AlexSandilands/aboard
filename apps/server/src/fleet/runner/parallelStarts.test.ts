import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SAIL_TASK_SESSIONS } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultRunGit, type RunGit } from "../../integrations/backup/backup.ts";
import { createGitFixture, git } from "../../test/gitRepo.ts";
import { createTestHarness } from "../../test/harness.ts";
import { PROCESS_TEST_TIMEOUT } from "../../test/timeouts.ts";
import type { FolderGate } from "./folderReads.ts";

// Several of an epic's tasks started on a machine at once (docs/features/sail.md#runners): each start fetches the
// project's checkout, and git lets one fetch at a time move a ref, so side by side all but one would fail.

const EPIC_BRANCH = "epic/4-checkout";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A checkout whose epic branch moved on origin, where the first fetch holds that branch's ref lock for a second. */
function movedEpic() {
  const repo = createGitFixture();
  cleanups.push(() => repo.cleanup());
  git(repo.checkout, "push", "--quiet", "origin", `main:refs/heads/${EPIC_BRANCH}`);
  git(repo.checkout, "fetch", "--quiet", "origin");
  // Moved in the origin itself, so the checkout doesn't know yet.
  git(repo.origin, "update-ref", `refs/heads/${EPIC_BRANCH}`, "refs/heads/feature");
  // Git's window between locking the ref and letting go is a few milliseconds; held open, the race always happens.
  const once = join(repo.root, "held").replaceAll("\\", "/");
  writeFileSync(
    join(repo.checkout, ".git", "hooks", "reference-transaction"),
    `#!/bin/sh\n[ "$1" = prepared ] && grep -q "refs/remotes/origin/${EPIC_BRANCH}" && mkdir "${once}" 2>/dev/null && sleep 1\nexit 0\n`,
    { mode: 0o755 },
  );
  return repo;
}

/** A machine, and `start(n)`: a Sail start of one of the epic's tasks, as Cortex sends it. */
function machineWith(checkout: string, folderGate?: FolderGate) {
  const folders: string[] = [];
  const fetches = { now: 0, most: 0 };
  const sailGit: RunGit = async (args, cwd, env, signal) => {
    if (args[0] !== "fetch") return defaultRunGit(args, cwd, env, signal);
    fetches.now += 1;
    fetches.most = Math.max(fetches.most, fetches.now);
    try {
      return await defaultRunGit(args, cwd, env, signal);
    } finally {
      fetches.now -= 1;
    }
  };
  const app = createTestHarness({
    role: "runner",
    worktreesDir: join(checkout, "..", "worktrees"),
    integrations: {
      log: { warn() {}, info() {} },
      runAgent: ({ cwd }) => {
        folders.push(cwd);
        return Promise.resolve(JSON.stringify({ type: "result", subtype: "success", result: "Done" }));
      },
      sailGit,
      ...(folderGate ? { runnerHost: { folderGate } } : {}),
    },
  });
  cleanups.push(() => app.db.close());
  const s = app.services;
  s.settings.update({ providers: [{ id: "claude-code", enabled: true, cliPath: null }] });
  const project = s.projects.create({ title: "App", workspaceRoot: checkout });
  const host = app.integrations.runnerHost;
  /** Sends a start, `times` over at once as when Cortex lost the answer to the first; the run's id. */
  const send = async (title: string, { times = 1, id = crypto.randomUUID() } = {}) => {
    const task = s.tasks.create({
      projectId: project.id,
      title,
      plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
    });
    // As Cortex sends it, under an id this machine has no run for. A task session: Start planned also asks Cortex a
    // last time, and no Cortex is here.
    const recorded = s.sail.record({
      automation: SAIL_TASK_SESSIONS,
      candidate: { dedupeKey: title, summary: title, taskId: task.id, projectId: project.id },
      dryRun: true,
    })!;
    const run = { ...recorded, id, status: "running" as const, dryRun: false };
    const request = {
      id: run.id,
      kind: "project-run",
      taskId: task.id,
      project: { id: project.id, title: project.title, folder: checkout, remote: null, remoteUrl: null },
      params: {
        request: {
          run,
          carriedTask: { ...s.tasks.summary(task.id), integrationBranch: EPIC_BRANCH },
          operation: "taskRun",
          prompt: "Build it",
          options: { runner: "headless", modelChoice: { provider: "claude-code", model: "haiku" } },
          workspace: { baseRef: EPIC_BRANCH, fromOrigin: true, prBase: EPIC_BRANCH },
        },
      },
    };
    await Promise.all(Array.from({ length: times }, () => host.work.start(request)));
    return run.id;
  };
  const start = async (title: string, opts?: Parameters<typeof send>[1]) => {
    const id = await send(title, opts);
    return vi.waitFor(
      async () => {
        const read = await host.work.read(id, 0, 0);
        expect(read.state).not.toBe("running");
        return read;
      },
      { timeout: 60_000, interval: 50 },
    );
  };
  /** A session the user starts on one of the epic's tasks, in a worktree of its own. */
  const session = (title: string) => {
    const task = s.tasks.create({ projectId: project.id, title });
    return host.interactive.session({
      taskId: task.id,
      harness: "claude-code",
      sessionId: crypto.randomUUID(),
      label: title,
      workspace: { mode: "new_worktree", baseRef: `origin/${EPIC_BRANCH}` },
      actor: "user",
      carried: {
        task: s.tasks.summary(task.id),
        project: { id: project.id, title: project.title, folder: checkout, remote: null, remoteUrl: null },
      },
    });
  };
  return { app, start, session, folders, fetches };
}

describe("tasks of one epic started at once on a machine", () => {
  it(
    "all start, from the epic's branch as origin has it now",
    async () => {
      const repo = movedEpic();
      const { start, folders, fetches } = machineWith(repo.checkout);
      const ended = await Promise.all([start("First"), start("Second"), start("Third")]);
      expect(ended.map((read) => read.error?.message ?? null)).toEqual([null, null, null]);
      expect(folders).toHaveLength(3);
      const moved = git(repo.origin, "rev-parse", EPIC_BRANCH);
      expect(folders.map((folder) => git(folder, "rev-parse", "HEAD"))).toEqual([moved, moved, moved]);
      // Not by trying again: they waited for each other.
      expect(fetches.most).toBe(1);
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "leave a session the user starts out of their queue, which still gets the branch as origin has it now",
    async () => {
      const repo = movedEpic();
      const { app, session } = machineWith(repo.checkout);
      // A T3 launch, say, which can hold the queue for minutes; and a fetch going on right now.
      let release!: () => void;
      const held = app.integrations.runnerHost.repoGate.run(
        repo.checkout,
        () => new Promise<void>((resolve) => (release = resolve)),
      );
      const fetching = defaultRunGit(["fetch", "--quiet", "origin"], repo.checkout);
      const lock = join(repo.checkout, ".git", "refs", "remotes", "origin", `${EPIC_BRANCH}.lock`);
      await vi.waitFor(() => expect(existsSync(lock)).toBe(true), { timeout: 10_000, interval: 10 });
      try {
        const { cwd } = await session("Look at it");
        expect(git(cwd, "rev-parse", "HEAD")).toBe(git(repo.origin, "rev-parse", EPIC_BRANCH));
      } finally {
        release();
        await Promise.all([held, fetching]);
      }
    },
    PROCESS_TEST_TIMEOUT,
  );
});

describe("work in a project's folder that doesn't open", () => {
  it("is refused before a run or a session does anything there", async () => {
    const repo = createGitFixture();
    cleanups.push(() => repo.cleanup());
    const asked: string[] = [];
    const { app, start, session, folders, fetches } = machineWith(repo.checkout, (folder) => {
      asked.push(folder);
      return Promise.resolve(folder);
    });
    const id = crypto.randomUUID();
    await expect(start("First", { id })).rejects.toThrow("didn't open");
    // Refused before this machine has a job for it, or records the run as one it took.
    expect((await app.integrations.runnerHost.work.read(id, 0, 0)).state).toBe("unknown");
    expect(app.services.sail.adopted(id)).toBeNull();
    await expect(session("Look at it")).rejects.toThrow("didn't open");
    expect(asked).toEqual([repo.checkout, repo.checkout]);
    expect([folders, fetches.most]).toEqual([[], 0]);
  });
});

describe("a start Cortex sends twice at once", () => {
  it(
    "runs one agent, though both are here before the project's folder was looked up",
    async () => {
      const repo = movedEpic();
      const { start, folders } = machineWith(repo.checkout);
      expect(await start("First", { times: 2 })).toMatchObject({ state: "done" });
      expect(folders).toHaveLength(1);
    },
    PROCESS_TEST_TIMEOUT,
  );
});
