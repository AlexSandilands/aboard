import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  type CarriedTask,
  defineMachineOperation,
  FLEET_FOLDER_REMOTES_PATH,
  FLEET_PROJECTS_PATH,
  FLEET_STATUS_PATH,
  type MachineFolderRemotes,
  type MachineProjectsResponse,
  MachineStatus,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { asConnected } from "../../http/guard.ts";
import { RunAbandonedError } from "../../sail/types.ts";
import { createTestHarness } from "../../test/harness.ts";
import { silentFolders } from "../../test/silentFolders.ts";
import { PROCESS_TEST_TIMEOUT } from "../../test/timeouts.ts";
import { createRunnerRelease } from "./runnerRelease.ts";
import { createFolderLooks, type FolderLooks } from "./folderLooks.ts";
import type { ProcessAnswer } from "./detachedSessions.ts";
import { createTurns } from "./folderReads.ts";
import { defineOperation } from "./operations.ts";
import { CONNECTION_PAIRING_ID } from "./outward.ts";

// A project's folder on a network drive that stopped answering (docs/features/fleet.md#projects-on-a-machine): the rest of
// the runner goes on, and work in that folder is refused until it answers.

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const WORK = defineMachineOperation({
  id: "test.work",
  scopes: ["project"],
  args: z.looseObject({}),
  timeoutMs: 30_000,
});

/** A machine with tmux and Claude Code, and no session running. */
const tmux = (file: string, args: readonly string[]): Promise<ProcessAnswer> => {
  if (file === "sh")
    return Promise.resolve({ code: 0, stdout: "tmux\t/usr/bin/tmux\nclaude\t/usr/bin/claude", stderr: "" });
  return Promise.resolve({ code: args[0] === "has-session" ? 1 : 0, stdout: "", stderr: "" });
};

/** A runner whose folders are in `home`, on a drive that goes silent folder by folder. */
function machine() {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), `${BRAND.id}-silent-`)));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const folder = (name: string) => {
    mkdirSync(join(home, name), { recursive: true });
    return join(home, name);
  };
  const drive = silentFolders();
  const silent = new Set<string>();
  const freshLooks = () => createFolderLooks({ files: drive.files, turn: createTurns() });
  let looks = freshLooks();
  const current: FolderLooks = {
    look: (...args) => looks.look(...args),
    lookOpened: (...args) => looks.lookOpened(...args),
    last: (path) => looks.last(path),
    place: (path) => looks.place(path),
    silent: (path) => looks.silent(path),
    // Whatever is read there waits for the drive first.
    read: (path, work, deadline) => looks.read(path, () => drive.files.stat(path).then(work), deadline),
    silentLast: (paths) => looks.silentLast(paths),
  };
  /** Held while set: a folder being opened waits for it. */
  let opening: Promise<void> | null = null;
  const gitIn: string[] = [];
  let worktreeList = "";
  /** Folders git never answers in, though they open. */
  const gitStuckIn = new Set<string>();
  let ran = 0;
  const app = createTestHarness({
    role: "runner",
    worktreesDir: join(home, "worktrees"),
    integrations: {
      log: { warn() {}, info() {} },
      detachedSessions: { platform: "linux", run: tmux },
      sailGit: (args, cwd) => {
        gitIn.push(cwd);
        if (gitStuckIn.has(cwd)) return new Promise(() => {});
        if (args[0] === "worktree") return Promise.resolve({ code: 0, stdout: worktreeList, stderr: "" });
        if (args[0] === "status") return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        return Promise.resolve({ code: 0, stdout: "git@github.com:acme/app.git\n", stderr: "" });
      },
      runnerHost: {
        home: () => home,
        folderLooks: current,
        folderGate: async (asked, read) => {
          await opening;
          if (silent.has(asked)) return asked;
          await read?.();
          return null;
        },
        operations: [
          defineOperation({
            spec: WORK,
            run: () => {
              ran += 1;
              return Promise.resolve({ ok: true });
            },
          }),
        ],
      },
    },
  });
  cleanups.push(() => app.db.close());
  const pairing = {
    tokenId: CONNECTION_PAIRING_ID,
    board: { instanceId: randomUUID(), name: "bridge" },
    pairedAt: new Date().toISOString(),
    lastUsedAt: null,
  };
  const ask = async (path: string, json?: unknown) => {
    const post = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json) };
    const request = new Request(`http://127.0.0.1${path}`, json === undefined ? {} : post);
    const res = await app.app.fetch(asConnected(request, pairing));
    expect(res.status).toBe(200);
    return res.json();
  };
  return {
    app,
    folder,
    home,
    gitIn,
    gitStuckIn,
    /** What git says the worktrees are: each folder and the branch it has checked out. */
    listWorktrees: (...worktrees: Array<[folder: string, branch: string]>) =>
      void (worktreeList = worktrees
        .map(([path, branch]) => `worktree ${path}\nbranch refs/heads/${branch}\n`)
        .join("\n")),
    asked: drive.asked,
    copies: app.services.workingCopies,
    host: app.integrations.runnerHost,
    ask,
    status: async () => MachineStatus.parse(await ask(FLEET_STATUS_PATH)),
    ran: () => ran,
    silence(path: string) {
      silent.add(path);
      drive.silence(path);
    },
    async answers() {
      silent.clear();
      await drive.release();
    },
    /** What was last seen is kept in memory only. */
    restart: () => void (looks = freshLooks()),
    /** Holds every folder being opened; the function lets them go on. */
    hold() {
      let go = () => {};
      opening = new Promise<void>((done) => (go = done));
      return () => {
        opening = null;
        go();
      };
    },
  };
}

const keyed = (id: string, folder: string) => ({ id, title: id, remote: null, remoteUrl: null, folder });
const cloned = (id: string) => ({
  id,
  title: id,
  remote: `github.com/acme/${id}`,
  remoteUrl: `git@github.com:acme/${id}.git`,
});

describe("what Cortex asks a machine while a project's drive is silent", () => {
  it("is answered in time: the others as they are, that one as it was last seen", async () => {
    const m = machine();
    const app = m.folder("app");
    const nas = m.folder("nas");
    const gone = m.folder("gone");
    for (const [id, at] of Object.entries({ app, nas, gone })) await m.copies.setCheckout(cloned(id), at);
    rmSync(gone, { recursive: true });
    await m.status();
    m.silence(nas);

    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const asked = Date.now();
    const status = await m.status();
    clearInterval(timer);
    // Cortex waits 15 seconds for it.
    expect(Date.now() - asked).toBeLessThan(6_000);
    expect(ticks).toBeGreaterThan(10);
    const states = (all: MachineProjectsResponse["projects"]) =>
      all.map((one) => `${one.projectId} ${one.state}`).toSorted((a, b) => a.localeCompare(b));
    const expected = ["app ready", "gone missing", "nas ready"];
    expect(states(status.checkouts ?? [])).toEqual(expected);
    const { projects } = (await m.ask(FLEET_PROJECTS_PATH)) as MachineProjectsResponse;
    expect(states(projects)).toEqual(expected);
    // Nor does the check of pushing from it go on saying it is being checked.
    await vi.waitFor(
      async () =>
        expect((await m.status()).pushes?.find((one) => one.projectId === "nas")).toMatchObject({
          state: "unknown",
          detail: "Its folder didn't answer; check the drive it is on.",
        }),
      { timeout: 10_000 },
    );
  });

  it("keeps a folder missing that was missing when it was last seen, and doesn't call one that never answered missing", async () => {
    const m = machine();
    const nas = m.folder("nas");
    await m.copies.setCheckout(cloned("nas"), nas);
    rmSync(nas, { recursive: true });
    const state = async () => (await m.status()).checkouts?.[0]?.state;
    expect(await state()).toBe("missing");
    m.silence(nas);
    expect(await state()).toBe("missing");
    m.restart();
    expect(await state()).toBe("ready");
  });

  it(
    "leaves the folder out of the repositories it is asked for, and starts no git in it",
    async () => {
      const m = machine();
      const app = m.folder("app");
      const nas = m.folder("nas");
      for (const at of [app, nas]) mkdirSync(join(at, ".git"));
      m.silence(nas);
      const { remotes } = (await m.ask(FLEET_FOLDER_REMOTES_PATH, { folders: [app, nas] })) as MachineFolderRemotes;
      expect(remotes.map((one) => one.folder)).toEqual([app]);
      expect(m.gitIn).not.toContain(nas);
      await m.answers();
      const again = (await m.ask(FLEET_FOLDER_REMOTES_PATH, { folders: [nas, app] })) as MachineFolderRemotes;
      expect(again.remotes.map((one) => one.folder).sort()).toEqual([app, nas].sort());
    },
    PROCESS_TEST_TIMEOUT,
  );
});

describe("the repositories a machine is asked for", () => {
  it(
    "come in time without the folder whose git waits for a drive elsewhere",
    async () => {
      const m = machine();
      const [app, linked] = [m.folder("app"), m.folder("linked")];
      for (const at of [app, linked]) mkdirSync(join(at, ".git"));
      m.gitStuckIn.add(linked);
      const before = Date.now();
      const { remotes } = (await m.ask(FLEET_FOLDER_REMOTES_PATH, { folders: [linked, app] })) as MachineFolderRemotes;
      expect(remotes.map((one) => one.folder)).toEqual([app]);
      expect(Date.now() - before).toBeLessThan(9_000);
    },
    PROCESS_TEST_TIMEOUT,
  );
});

describe("whose folder it is while a drive is silent", () => {
  it("is told for one that answers, whatever another project's does", async () => {
    const m = machine();
    const nas = m.folder("nas");
    await m.copies.folderProject(keyed("nas", nas));
    m.silence(nas);
    const app = m.folder("app");
    expect(await m.copies.folderProject(keyed("app", app))).toMatchObject({ workspaceRoot: app });
    const clone = m.folder("clone");
    expect(await m.copies.setCheckout(cloned("clone"), clone)).toMatchObject({ workspaceRoot: clone });
  });

  it.skipIf(process.platform === "win32")("goes by where a silent one was last seen", async () => {
    const m = machine();
    const notes = m.folder("notes");
    const link = join(m.home, "link");
    symlinkSync(notes, link);
    await m.copies.folderProject(keyed("first", link));
    m.silence(link);
    await expect(m.copies.folderProject(keyed("second", notes))).rejects.toThrow("already another project's folder");
    await expect(m.copies.setCheckout(cloned("third"), notes)).rejects.toThrow("already the checkout of another");
  });

  it("isn't settled for the silent one itself: work there is refused and nothing is made", async () => {
    const m = machine();
    const nas = m.folder("nas");
    m.silence(nas);
    await expect(m.copies.folderProject(keyed("nas", nas))).rejects.toThrow("didn't open");
    await expect(m.copies.setCheckout(cloned("nas"), nas)).rejects.toThrow("didn't open");
    expect(m.copies.boardProjects()).toEqual([]);
    expect(m.app.services.projects.list({ includeArchived: true }).filter((p) => p.workspaceRoot)).toEqual([]);
    await m.answers();
    expect(await m.copies.folderProject(keyed("nas", nas))).toMatchObject({ workspaceRoot: nas });
  });

  it("goes to one of two projects that ask for it at once", async () => {
    const m = machine();
    const notes = m.folder("notes");
    const both = await Promise.allSettled([
      m.copies.folderProject(keyed("first", notes)),
      m.copies.folderProject(keyed("second", notes)),
      m.copies.setCheckout(cloned("third"), notes),
    ]);
    expect(both.filter((one) => one.status === "fulfilled")).toHaveLength(1);
    expect(m.copies.boardProjects()).toHaveLength(1);
  });
});

describe("a job whose project's folder is being looked up", () => {
  const job = (folder: string, extra: Record<string, unknown> = {}) => ({
    id: "operation-1",
    kind: "operation",
    target: { scope: "project", projectId: "notes", project: keyed("notes", folder) },
    operation: WORK.id,
    args: { carried: { task: { id: "task-1" } } },
    timeoutMs: 30_000,
    ...extra,
  });

  it("starts once when it is sent twice meanwhile", async () => {
    const m = machine();
    const notes = m.folder("notes");
    const go = m.hold();
    const sent = [m.host.work.start(job(notes)), m.host.work.start(job(notes))];
    go();
    await Promise.all(sent);
    await vi.waitFor(async () => expect((await m.host.work.read("operation-1", 0, 0)).state).toBe("done"));
    expect(m.ran()).toBe(1);
  });

  it.each([
    ["with no count", {}, undefined],
    ["with a later count", { fence: 3 }, 4],
  ])("doesn't start when its task is stopped meanwhile, %s", async (_what, extra, fence) => {
    const m = machine();
    const notes = m.folder("notes");
    const go = m.hold();
    const sent = m.host.work.start(job(notes, extra));
    const refused = sent.catch((error: unknown) => error);
    await m.host.stopper.stop("task-1", "requested", [], fence);
    go();
    expect(await refused).toBeInstanceOf(RunAbandonedError);
    expect(m.ran()).toBe(0);
  });

  it("is refused while the folder doesn't open, and starts once it does", async () => {
    const m = machine();
    const notes = m.folder("notes");
    m.silence(notes);
    await expect(m.host.work.start(job(notes))).rejects.toThrow("didn't open");
    await m.answers();
    await m.host.work.start(job(notes));
    await vi.waitFor(() => expect(m.ran()).toBe(1));
  });
});

describe("a session or thread started in a folder that doesn't open", () => {
  /** A task of a project with a repository, whose folder went silent after it was set up. */
  const silentTask = async () => {
    const m = machine();
    const nas = m.folder("nas");
    const project = await m.copies.setCheckout(cloned("nas"), nas);
    const task = m.app.services.tasks.create({ projectId: project.id, title: "Edit" });
    const session = m.app.services.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: randomUUID(),
          cwd: nas,
          machine: { id: m.app.instanceId, name: "engine" },
        },
      },
      "claude",
    );
    const carried = { task: m.app.services.tasks.summary(task.id), project: cloned("nas") };
    m.silence(nas);
    m.gitIn.length = 0;
    return { m, nas, task, session, carried };
  };

  it("is refused before a T3 thread's branch is fetched there", async () => {
    const { m, task, carried } = await silentTask();
    const start = (baseRef: string) =>
      m.host.interactive.t3({
        op: "start",
        taskId: task.id,
        actor: "user",
        carried,
        input: {
          prompt: "Do the work",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
          runtimeMode: "full-access",
          workspace: { mode: "new_worktree", baseRef, startFromOrigin: true },
        },
      });
    // From the task's target branch, which is readied first, and from any other.
    await expect(start("origin/main")).rejects.toThrow("didn't open");
    await expect(start("origin/feature")).rejects.toThrow("didn't open");
    expect(m.gitIn).toEqual([]);
  });

  it("is refused before the dialog's branches are read there, and before an ended session is resumed there", async () => {
    const { m, task, session, carried } = await silentTask();
    await expect(m.host.interactive.detached({ op: "options", projectId: "nas" })).rejects.toThrow("didn't open");
    await expect(
      m.host.interactive.detached({ op: "open", taskId: task.id, linkId: session.id, carried }),
    ).rejects.toThrow("didn't open");
    expect(m.gitIn).toEqual([]);
  });

  it("is looked up without holding the runner when the task is stopped or cleaned up", async () => {
    const { m, nas, task, carried } = await silentTask();
    m.asked.length = 0;
    await m.host.stopper.stop(task.id, "requested", carried.task.links);
    expect(m.asked).toEqual([nas]);
    await m.answers();
    m.asked.length = 0;
    // The project's own folder is nobody's worktree to remove.
    expect(await m.host.release.clean({ carried, mergedHeads: [], worktrees: [nas], onlyMerged: false })).toEqual({
      kept: [],
    });
    expect(m.asked).toContain(nas);
    expect(m.gitIn).toEqual([]);
  });
});

describe("a session in a silent folder its project has moved from", () => {
  it("is judged by where it was last seen when the task's branches are read", async () => {
    const m = machine();
    const app = m.folder("app");
    const worktree = m.folder("worktree");
    // Read synchronously, the link would lead into the worktree whatever the drive does.
    const nas = join(m.home, "nas");
    symlinkSync(worktree, nas);
    const project = await m.copies.setCheckout(cloned("app"), app);
    const task = m.app.services.tasks.create({ projectId: project.id, title: "Edit" });
    m.app.services.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: randomUUID(),
          cwd: nas,
          machine: { id: m.app.instanceId, name: "engine" },
        },
      },
      "claude",
    );
    m.listWorktrees([app, "main"], [worktree, "edit"]);
    const carried = { task: m.app.services.tasks.summary(task.id), project: cloned("app") };
    m.silence(nas);

    m.asked.length = 0;
    expect(await m.host.release.codeState({ carried, worktrees: [] })).toMatchObject({ branch: null });
    expect(m.asked).toContain(nas);
    const gaveUp = await m.host.release.giveUp(task.id, carried, 2);
    expect(gaveUp.branches).toEqual([]);
    expect(m.gitIn).not.toContain(nas);

    await m.answers();
    expect(await m.host.release.codeState({ carried, worktrees: [] })).toMatchObject({ branch: "edit" });
  });
});

describe("a worktree git lists on a drive that doesn't answer", () => {
  /** A task whose pull request's branch is checked out in `nas`, a worktree the user made; the project's folder answers. */
  const listed = async () => {
    const m = machine();
    const app = m.folder("app");
    // Read synchronously, the link would lead into the project's own folder whatever the drive does.
    const nas = join(m.home, "nas");
    symlinkSync(app, nas);
    const project = await m.copies.setCheckout(cloned("app"), app);
    const task = m.app.services.tasks.create({ projectId: project.id, title: "Edit" });
    const summary = m.app.services.tasks.summary(task.id);
    const carried = {
      task: { ...summary, workingBranch: { name: "edit", takenAt: "2026-12-01T00:00:00Z" } },
      project: cloned("app"),
    } as unknown as CarriedTask;
    m.listWorktrees([app, "main"], [nas, "edit"]);
    m.silence(nas);
    m.gitIn.length = 0;
    return { m, nas, task, carried };
  };

  it("leaves what it holds unknown when the task's code is asked about, and starts no git there", async () => {
    const { m, nas, carried } = await listed();
    expect(await m.host.release.codeState({ carried, worktrees: [] })).toMatchObject({
      branch: "edit",
      unreadDirty: [nas],
    });
    expect(m.gitIn).not.toContain(nas);
  });

  it("has a give-up fail before it pushes anything, and asked again", async () => {
    const { m, nas, task, carried } = await listed();
    await expect(m.host.release.giveUp(task.id, carried, 2)).rejects.toThrow("didn't open");
    expect(m.gitIn).not.toContain(nas);
  });
});

describe.skipIf(process.platform === "win32")("a session behind a link in one of the runner's worktrees", () => {
  const linked = async () => {
    const m = machine();
    const app = m.folder("app");
    const worktree = join(m.home, "worktrees", "app", "1-edit");
    mkdirSync(worktree, { recursive: true });
    // Read synchronously, the link would lead into the project's own folder whatever the drive does.
    const nas = join(worktree, "nas");
    symlinkSync(app, nas);
    const project = await m.copies.setCheckout(cloned("app"), app);
    const task = m.app.services.tasks.create({ projectId: project.id, title: "Edit" });
    m.app.services.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: randomUUID(),
          cwd: nas,
          machine: { id: m.app.instanceId, name: "engine" },
        },
      },
      "claude",
    );
    const carried = { task: m.app.services.tasks.summary(task.id), project: cloned("app") };
    m.listWorktrees([app, "main"]);
    m.silence(nas);
    m.gitIn.length = 0;
    return { m, nas, task, carried };
  };

  it("leaves what is there unknown while the drive doesn't answer, and starts no git there", async () => {
    const { m, nas, carried } = await linked();
    expect(await m.host.release.codeState({ carried, worktrees: [] })).toMatchObject({ unreadDirty: [nas] });
    expect(m.gitIn).not.toContain(nas);
    await m.answers();
    // It leads to the project's own folder, which isn't the task's.
    expect(await m.host.release.codeState({ carried, worktrees: [] })).not.toHaveProperty("unreadDirty");
  });

  it("has a give-up and a clean-up fail, and asked again", async () => {
    const { m, nas, task, carried } = await linked();
    const clean = () => m.host.release.clean({ carried, mergedHeads: [], worktrees: [nas], onlyMerged: false });
    await expect(m.host.release.giveUp(task.id, carried, 2)).rejects.toThrow("didn't open");
    await expect(clean()).rejects.toThrow("didn't open");
    expect(m.gitIn).not.toContain(nas);
    await m.answers();
    expect((await m.host.release.giveUp(task.id, carried, 2)).kept).toEqual([]);
    expect(await clean()).toEqual({ kept: [] });
    expect(m.gitIn).not.toContain(nas);
  });
});

describe("cleaning up after a task whose checkout doesn't answer", () => {
  it("is refused until it does, as removing a worktree starts git there", async () => {
    const m = machine();
    const nas = m.folder("nas");
    const project = await m.copies.setCheckout(cloned("nas"), nas);
    const task = m.app.services.tasks.create({ projectId: project.id, title: "Edit" });
    const carried = { task: m.app.services.tasks.summary(task.id), project: cloned("nas") };
    const worktree = join(m.home, "worktrees", "nas", "1-edit");
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, ".git"), `gitdir: ${join(nas, ".git", "worktrees", "1-edit")}\n`);
    m.gitIn.length = 0;
    m.silence(join(nas, ".git"));
    const clean = () => m.host.release.clean({ carried, mergedHeads: [], worktrees: [worktree], onlyMerged: false });
    await expect(clean()).rejects.toThrow("didn't open");
    expect(m.gitIn).toEqual([]);
    await m.answers();
    await clean();
    expect(m.gitIn).toContain(worktree);
  });
});

describe("giving up a task whose project's folder doesn't open", () => {
  it("stops its work at once, and fails until the folder can be looked in", async () => {
    const m = machine();
    const notes = m.folder("notes");
    const project = await m.copies.folderProject(keyed("notes", notes));
    const task = m.app.services.tasks.create({ projectId: project.id, title: "Edit" });
    const carried = { task: m.app.services.tasks.summary(task.id), project: keyed("notes", notes) };
    let aborted = false;
    const work = m.host.stopper.guard(
      task.id,
      "Start planned",
      (signal) =>
        new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => ((aborted = true), resolve()), { once: true }),
        ),
    );
    work.catch(() => {});
    m.silence(notes);
    await expect(m.host.release.giveUp(task.id, carried, 2)).rejects.toThrow("didn't open");
    expect(aborted).toBe(true);
    await m.answers();
    // The one that gets through still says what the first stopped.
    const gaveUp = await m.host.release.giveUp(task.id, carried, 2);
    expect(gaveUp.stopped.length).toBeGreaterThan(0);
  });

  it("fails too while the worktree of one of its threads doesn't open, and starts no git there", async () => {
    const m = machine();
    const app = m.folder("app");
    const nas = m.folder("nas");
    const project = await m.copies.setCheckout(cloned("app"), app);
    const task = m.app.services.tasks.create({ projectId: project.id, title: "Edit" });
    const machineRef = { id: m.app.instanceId, name: "engine" };
    m.app.services.links.add(
      task.id,
      { t3Thread: { environmentId: "env", threadId: "th", machine: machineRef } },
      "claude",
    );
    const carried = { task: m.app.services.tasks.summary(task.id), project: cloned("app") };
    const gitIn: string[] = [];
    let silent = true;
    let stops = 0;
    const release = createRunnerRelease({
      services: () => m.app.services,
      jobs: { runningFor: () => false, sentSince: () => [] },
      runGit: (_args, cwd) => {
        gitIn.push(cwd);
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
      worktreesDir: m.folder("worktrees"),
      instanceId: m.app.instanceId,
      stopper: { stop: () => Promise.resolve({ stopped: stops++ === 0 ? ["the thread"] : [], left: [] }) },
      threadWorktree: () => Promise.resolve(nas),
      folderGate: (folder) => Promise.resolve(silent && folder === nas ? nas : null),
      log: { warn() {}, info() {} },
    });
    await expect(release.giveUp(task.id, carried, 2)).rejects.toThrow("didn't open");
    // What it holds is unknown, which is said rather than called clean.
    expect(await release.codeState({ carried, worktrees: [] })).toMatchObject({ unreadDirty: [nas] });
    expect(gitIn).not.toContain(nas);
    silent = false;
    expect((await release.giveUp(task.id, carried, 2)).stopped).toEqual(["the thread"]);
    expect(gitIn).toContain(nas);
  });
});
