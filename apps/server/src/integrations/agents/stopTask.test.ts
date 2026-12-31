import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskLink } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createFolderLooks, type FolderLooks } from "../../fleet/runner/folderLooks.ts";
import { createTurns } from "../../fleet/runner/folderReads.ts";
import { RunAbandonedError, type Runner, type RunnerResult } from "../../sail/types.ts";
import { silentFolders } from "../../test/silentFolders.ts";
import type { ThreadLink } from "../t3/t3.ts";
import { createTaskStopper } from "./stopTask.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HERE = "here";

function setup(
  links: unknown[] = [],
  own: {
    ended?: "stopped" | "in_app";
    interrupt?: () => Promise<boolean>;
    current?: (taskId: string) => Promise<readonly TaskLink[] | null>;
    looks?: FolderLooks;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "stop-"));
  dirs.push(root);
  const worktrees = join(root, "worktrees");
  mkdirSync(join(worktrees, "one"), { recursive: true });
  mkdirSync(join(root, "checkout"));
  const calls: string[] = [];
  const stopper = createTaskStopper({
    services: () =>
      ({
        tasks: { summary: () => ({ number: 1, prefix: null, links: links as TaskLink[] }) },
      }) as never,
    jobs: { stopFor: (id) => (id === "task" ? ["shell", "script"] : []), sentSince: () => [] },
    t3: {
      interruptThread: async (link, reason) => {
        calls.push(`interrupt ${link.ref.threadId}: ${reason}`);
        return own.interrupt ? own.interrupt() : true;
      },
    },
    ownThread: (link: ThreadLink) => link.ref.environmentId === "mine",
    sessions: () => ({
      end: async (link) => {
        calls.push(`end ${link.ref.sessionId}`);
        return own.ended ?? "stopped";
      },
    }),
    ...(own.current ? { currentLinks: own.current } : {}),
    instanceId: HERE,
    worktreesDir: worktrees,
    ...(own.looks ? { looks: own.looks } : {}),
    settleMs: 50,
    log: { info: () => {}, warn: () => {} },
  });
  return { stopper, calls, root, worktrees };
}

const request = (taskId: string | null) =>
  ({ run: { id: "run", taskId, automation: "reviewLocal" }, label: "Review locally" }) as never;
const RESULT = { result: "Done" } as unknown as RunnerResult;

/** A runner that goes on until its signal fires; `deaf` ignores it. */
const going = (deaf = false): { inner: Runner; wanted: () => boolean | undefined } => {
  let asked: (() => boolean) | undefined;
  return {
    wanted: () => asked?.(),
    inner: {
      start: (r) => {
        asked = r.stillWanted;
        return new Promise((_resolve, reject) => {
          if (!deaf) r.signal!.addEventListener("abort", () => reject(new Error("killed")));
        });
      },
    },
  };
};

describe("stopping a running task", () => {
  it("ends the task's runs as abandoned, with its commands, and leaves other tasks' alone", async () => {
    const { stopper } = setup();
    const one = going();
    const two = going();
    const mine = stopper.runner(one.inner).start(request("task"), () => {});
    const other = stopper.runner(two.inner).start(request("other"), () => {});
    let otherEnded = false;
    void other.finally(() => (otherEnded = true)).catch(() => {});
    const ended = mine.catch((error: unknown) => error);
    expect(one.wanted()).toBe(true);
    expect(await stopper.stop("task", "moved away")).toEqual({
      stopped: ["a command", "a script", "Review locally"],
      left: [],
    });
    expect(await ended).toEqual(new RunAbandonedError("moved away"));
    expect(one.wanted()).toBe(false);
    expect(two.wanted()).toBe(true);
    expect(otherEnded).toBe(false);
  });

  it("says so when a run won't end, and passes on what a run answers when nobody stopped it", async () => {
    const { stopper } = setup();
    void stopper.runner(going(true).inner).start(request("task"), () => {});
    expect((await stopper.stop("task", "moved away")).left).toEqual(["Review locally (it is still ending)"]);
    expect(await stopper.runner({ start: async () => RESULT }).start(request("calm"), () => {})).toBe(RESULT);
  });

  it.skipIf(process.platform === "win32")(
    "leaves a session behind a link in a worktree while the link's drive doesn't answer, and says so",
    async () => {
      const links: unknown[] = [];
      const drive = silentFolders();
      const looks = createFolderLooks({ files: drive.files, turn: createTurns() });
      const { stopper, calls, root, worktrees } = setup(links, { looks });
      const cwd = join(worktrees, "one", "nas");
      symlinkSync(join(root, "checkout"), cwd);
      drive.silence(cwd);
      links.push({
        kind: "agent_session",
        ref: { harness: "codex", sessionId: "linked", cwd },
        snapshot: { status: "busy", inApp: false },
      });
      expect((await stopper.stop("task", "moved away")).left).toEqual([
        `the Codex session in ${cwd} (its folder doesn't answer)`,
      ]);
      expect(calls).toEqual([]);
    },
  );

  it("stops this computer's threads and the sessions in its worktrees, never one in the user's own checkout", async () => {
    const links: unknown[] = [];
    const { stopper, calls, root, worktrees } = setup(links);
    const session = (sessionId: string, cwd: string, machine?: string, status = "busy") => ({
      kind: "agent_session",
      ref: { harness: "claude-code", sessionId, cwd, ...(machine ? { machine: { id: machine, name: machine } } : {}) },
      snapshot: { status, inApp: false },
    });
    const thread = (threadId: string, environmentId: string) => ({
      kind: "t3_thread",
      ref: { threadId, environmentId },
      snapshot: { title: threadId, status: "working" },
    });
    links.push(
      thread("t-mine", "mine"),
      thread("t-other", "other"),
      session("in-worktree", join(worktrees, "one"), HERE),
      session("elsewhere", join(worktrees, "one"), "another"),
      session("own-checkout", join(root, "checkout")),
      session("idle-checkout", join(root, "checkout"), HERE, "not_running"),
    );
    const out = await stopper.stop("task", "moved away");
    expect(calls).toEqual(["interrupt t-mine: moved away", "end in-worktree"]);
    expect(out.stopped).toEqual([
      "a command",
      "a script",
      'the T3 Code thread "t-mine"',
      `the Claude Code session in ${join(worktrees, "one")}`,
    ]);
    expect(out.left).toEqual([
      `the Claude Code session in ${join(root, "checkout")} (it isn't in a worktree made for the task)`,
    ]);
  });

  it("stops a thread a carried run started and linked on Cortex since, when it stopped the run", async () => {
    const thread = (id: string, threadId: string) =>
      ({
        id,
        kind: "t3_thread",
        ref: { threadId, environmentId: "mine" },
        snapshot: { title: threadId, status: "working" },
      }) as unknown as TaskLink;
    const asked: string[] = [];
    const { stopper, calls } = setup([], {
      // This machine has no copy of the task; Cortex has the thread its run started.
      current: async (taskId) => {
        asked.push(taskId);
        return [thread("l2", "since")];
      },
    });
    const run = going();
    // The run is told to stop, then its thread is linked: what it started is stopped when it ends.
    const ended = stopper
      .runner(run.inner)
      .start(request("task"), () => {})
      .catch(() => null);
    await stopper.stop("task", "moved away");
    await ended;
    expect(calls).toContain("interrupt since: moved away");
    expect(asked.length).toBeGreaterThan(0);

    // Links Cortex sent with the stop are its own as they are now: nothing more is asked.
    asked.length = 0;
    calls.length = 0;
    await stopper.stop("task", "moved away", [thread("l1", "sent")]);
    expect(asked).toEqual([]);
    expect(calls).toEqual(["interrupt sent: moved away"]);
  });

  it("stops what a carried run reported here, though Cortex has linked none of it and the stop came with links", async () => {
    const { stopper, calls, worktrees } = setup([], { current: async () => [] });
    const told: string[] = [];
    const sessionId = "6b0f8f5e-3c1a-4d6e-9f1e-2a3b4c5d6e7f";
    const carried = {
      run: { id: "run", taskId: "task", automation: "startPlanned" },
      label: "Start planned",
      onThread: (ref: { threadId: string }) => told.push(`thread ${ref.threadId}`),
      onSession: (ref: { sessionId: string }) => told.push(`session ${ref.sessionId}`),
    };
    // It starts a thread and a session, then fails as it is stopped: neither has reached Cortex.
    const inner: Runner = {
      start: (r) => {
        r.onThread!({ environmentId: "mine", threadId: "fresh" });
        r.onSession!({ harness: "claude-code", sessionId, cwd: join(worktrees, "one") });
        return new Promise((_resolve, reject) =>
          r.signal!.addEventListener("abort", () => reject(new Error("killed"))),
        );
      },
    };
    const ended = stopper
      .runner(inner)
      .start(carried as never, () => {})
      .catch(() => null);
    const out = await stopper.stop("task", "moved away", []);
    await ended;
    // Cortex still hears of both, as before.
    expect(told).toEqual(["thread fresh", `session ${sessionId}`]);
    expect(calls).toContain("interrupt fresh: moved away");
    expect(calls).toContain(`end ${sessionId}`);
    expect(out.stopped).toContain('the T3 Code thread "fresh"');
  });

  it("stops what it knows of when Cortex can't say what the task has now", async () => {
    const thread = { id: "l1", kind: "t3_thread", ref: { threadId: "known", environmentId: "mine" } };
    const { stopper, calls } = setup([thread], { current: () => Promise.reject(new Error("unreachable")) });
    await stopper.stop("task", "moved away");
    expect(calls).toEqual(["interrupt known: moved away"]);
  });

  it("names a thread it couldn't reach only when it was working", async () => {
    const thread = (status: string, title = status, syncedAt: string | null = "2026-01-05T10:00:00.000Z") => ({
      kind: "t3_thread",
      ref: { threadId: title, environmentId: "mine" },
      snapshot: { title, status },
      syncedAt,
    });
    const down = { interrupt: () => Promise.reject(new Error("T3 Code isn't running")) };
    // Cortex marked the last one idle itself as the task left: it was at work.
    const { stopper } = setup([thread("working"), thread("done"), thread("idle", "cut off", null)], down);
    expect((await stopper.stop("other", "x")).left).toEqual([
      'the T3 Code thread "working" (T3 Code isn\'t running)',
      'the T3 Code thread "cut off" (T3 Code isn\'t running)',
    ]);
  });
});
