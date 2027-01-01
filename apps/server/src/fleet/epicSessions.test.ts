import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AgentSessionStatus,
  LINK_STATUS_MAX,
  type LinkStatusReply,
  type T3ThreadSnapshot,
  type TaskLink,
} from "@repo/contracts";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { asOwner } from "../test/signIn.ts";
import { liveAgent } from "../sail/liveAgent.ts";

// An epic's own sessions and threads, and those of a Planned task: no machine holds an epic, and a planning chat runs
// wherever the user opened it, so the machine their links name is asked about them
// (docs/features/fleet.md#tasks-on-a-machine-of-cortex).

const stops: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const stop of stops.splice(0).toReversed()) await stop();
});

/** Moves the time links are made and read at on by five minutes. */
const later = () => {
  const at = Date.now() + 5 * 60_000;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
};

const SESSION = "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f";

/** A board with an epic, and a machine where a Claude Code session of the epic's runs in a process that is alive. */
async function setup() {
  const root = mkdtempSync(join(tmpdir(), "epic-sessions-"));
  stops.push(() => rmSync(root, { recursive: true, force: true }));
  const claudeDir = join(root, ".claude");
  mkdirSync(join(claudeDir, "sessions"), { recursive: true });
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    board: { fleet: { pollWaitMs: 50 } },
    runnerSessionDirs: {
      claudeDir,
      copilotDir: join(root, ".copilot"),
      antigravityDir: join(root, ".agy"),
      antigravityAppDir: join(root, ".agy-app"),
      codexHome: join(root, ".codex"),
    },
    runner: {
      processProbe: {
        isAlive: () => true,
        startTimes: () => Promise.resolve(null),
        lockHolders: async () => null,
        about: async () => new Map(),
        cwd: async () => null,
        args: async () => null,
        end: () => {},
      },
    },
  });
  stops.push(pair.stop);
  const { board, runner, machine } = pair;
  const { links, projects, tasks } = board.services;
  const project = projects.create({ title: "App", repository: "github.com/acme/app" });
  const epic = asOwner(() => tasks.createEpic({ projectId: project.id, title: "Checkout" }, [], "user"));
  const engine = { id: runner.instanceId, name: "engine" };
  const linkSession = (taskId = epic.id) =>
    links.add(
      taskId,
      { agentSession: { harness: "claude-code", sessionId: SESSION, cwd: root, machine: engine } },
      "claude",
    );
  /** What Claude Code writes of the session on the machine. */
  const says = (status: string) =>
    writeFileSync(
      join(claudeDir, "sessions", "4242.json"),
      JSON.stringify({ pid: 4242, sessionId: SESSION, cwd: root, status, entrypoint: "cli" }),
    );
  const statusOf = (link: TaskLink) =>
    (links.get(link.id) as Extract<TaskLink, { kind: "agent_session" }>).snapshot?.status;
  const read = () => board.integrations.fleetSync.handBackFinished(machine.id);
  /** A task planned in a chat of the user's, which no machine holds. */
  const planned = () =>
    asOwner(() =>
      tasks.create({
        projectId: project.id,
        title: "Add a basket",
        plan: { phases: [{ title: "Do it", steps: [{ title: "Write it" }] }] },
      }),
    );
  return { ...pair, epic, planned, engine, linkSession, says, statusOf, read };
}

describe("a planning chat on a machine that doesn't hold its Planned task", () => {
  it("is read by the machine its link names, and holds its task while it works or its machine's answers fail", async () => {
    const { board, runner, planned, linkSession, says, statusOf, read } = await setup();
    const task = planned();
    expect(board.services.holds.get(task.id)).toBeNull();
    const link = linkSession(task.id);
    const live = async () => {
      later();
      await read();
      return liveAgent(board.services, task.id);
    };
    says("busy");
    expect(await live()).toContain("is still working");
    says("idle");
    expect(await live()).toBeNull();
    expect(statusOf(link)).toBe("idle");
    const status = vi.spyOn(runner.integrations, "linkStatus").mockRejectedValueOnce(new Error("boom"));
    expect(await live()).toContain("may still be at work");
    expect(status).toHaveBeenCalledOnce();
    expect(await live()).toBeNull();
  });

  /** A planning chat linked by its thread, and by a session beside it; `now` reads what the machine then answers. */
  const chat = async (harness: "claude-code" | "antigravity", withSession = true) => {
    const pair = await setup();
    const { board, runner, planned, engine, linkSession, read } = pair;
    const task = planned();
    board.services.links.add(task.id, { t3Thread: { environmentId: "env", threadId: "t", machine: engine } }, harness);
    const session = withSession ? linkSession(task.id) : null;
    const says = vi.spyOn(runner.integrations, "linkStatus");
    const thread = (over: Partial<T3ThreadSnapshot> = {}) => [
      { threadId: "t", snapshot: { title: "Planning", status: "done" as const, harness, ...over } },
    ];
    const sessionIs = (status: AgentSessionStatus, inApp: boolean) =>
      withSession ? [{ sessionId: SESSION, snapshot: { status, inApp } }] : [];
    /** What Start planned is told once the machine answered `reply`, or failed to. */
    const now = async (reply: LinkStatusReply | Error) => {
      if (reply instanceof Error) says.mockRejectedValue(reply);
      else says.mockResolvedValue(reply);
      later();
      await read();
      return liveAgent(board.services, task.id);
    };
    return { ...pair, task, session, thread, sessionIs, now };
  };

  it.each([
    ["by itself", false],
    ["beside an idle session", true],
  ])(
    "holds its task by its thread %s while that can't be read, until it is read again",
    async (_beside, withSession) => {
      const { thread, sessionIs, now } = await chat("antigravity", withSession);
      const sessions = sessionIs("idle", false);
      const over = { sessions, threads: thread(), environmentId: "env" };
      const working = { ...over, threads: thread({ status: "working" }) };
      expect(await now(over)).toBeNull();
      const unread: Array<[why: string, reply: LinkStatusReply | Error]> = [
        ["its T3 Code can't be asked", { sessions, threads: [], threadsUnread: true }],
        ["another T3 Code answers there", { sessions, threads: [], environmentId: "other" }],
        ["an older runner leaves the thread out", { sessions, threads: [] }],
        ["the whole answer fails", new Error("boom")],
      ];
      for (const [why, reply] of unread) {
        expect(await now(reply), `while ${why}`).toContain('thread "Planning" on engine may still be at work');
        // It had gone on working meanwhile, and that word stands while it can't be read again.
        expect(await now(working), `after ${why}`).toContain("is still working");
        expect(await now(reply), `while ${why}, last read working`).toContain("is still working");
        expect(await now(over), `after ${why}`).toBeNull();
      }
    },
  );

  it("holds its task by its session while that can't be read, though its thread was done", async () => {
    const { board, session, thread, sessionIs, now } = await chat("claude-code");
    const mayBe = "Claude Code session on engine may still be at work";
    for (const status of ["idle", "running", "not_running"] as const) {
      const sessions = sessionIs(status, true);
      const settled = { sessions, threads: thread({ settled: true }), environmentId: "env" };
      const done = { ...settled, threads: thread() };
      expect(await now(settled), `last read ${status}`).toBeNull();
      expect(await now(new Error("boom")), `${status}, then no answer`).toContain(mayBe);
      expect(board.services.links.get(session!.id)).toMatchObject({ snapshot: { status: "unknown" } });
      // The user had resumed it in a terminal.
      expect(await now({ ...settled, sessions: sessionIs("busy", false) })).toContain("is still working");
      expect(await now(done), `${status}, read again`).toBeNull();
      expect(await now({ ...done, sessions: [] }), `${status}, then left out`).toContain(mayBe);
      expect(await now(done)).toBeNull();
    }
    // Open, which only its thread could say more of.
    const open = { sessions: sessionIs("running", true), threads: [], threadsUnread: true };
    expect(await now(open)).toContain("may still be at work");
  });

  it("leaves its task free by a thread that was over, once that is settled, archived, gone or on a machine that is away", async () => {
    const { thread, net, now } = await chat("antigravity", false);
    const unread = { sessions: [], threads: [], threadsUnread: true };
    for (const over of [{ settled: true }, { archived: true }]) {
      expect(await now({ sessions: [], threads: thread(over), environmentId: "env" })).toBeNull();
      expect(await now(unread), `unread, last ${Object.keys(over).join()}`).toBeNull();
    }
    expect(await now({ sessions: [], threads: thread(), environmentId: "env" })).toBeNull();
    expect(await now({ sessions: [], threads: [], environmentId: "env" }), "gone from its T3 Code").toBeNull();
    expect(await now({ sessions: [], threads: thread(), environmentId: "env" })).toBeNull();
    net.up = false;
    expect(await now(unread), "its machine is away").toBeNull();
  });

  it.each(["removed", "replaced"] as const)(
    "goes on holding its task once its machine is %s, unless its thread was read as over",
    async (how) => {
      const { board, runner, machine, planned, engine, linkSession, read } = await setup();
      const { links, holds, fleet } = board.services;
      const chatOf = (threadId: string) => {
        const task = planned();
        const ref = { environmentId: "env", threadId, machine: engine };
        return { task, link: links.add(task.id, { t3Thread: ref }, "claude") };
      };
      const [works, held, unread, over] = [chatOf("works"), chatOf("held"), chatOf("unread"), chatOf("over")];
      holds.place(held.task.id, machine.id, "user");
      // The chat's own session, which says no more than its thread does.
      const own = linkSession(over.task.id);
      const thread = (threadId: string, status: "working" | "done") => ({
        threadId,
        snapshot: { title: "Planning", status, harness: "claude-code" as const },
      });
      const live = ({ task }: { task: { id: string } }) => liveAgent(board.services, task.id);
      const says = vi.spyOn(runner.integrations, "linkStatus");
      const sessions = [{ sessionId: SESSION, snapshot: { status: "running" as const, inApp: true } }];
      const threads = [thread("works", "working"), thread("held", "working"), thread("over", "done")];
      says.mockResolvedValue({ sessions, threads: [...threads, thread("unread", "done")] });
      // Long enough after they were linked for a session's idle to count.
      later();
      await read();
      expect([live(unread), live(over)]).toEqual([null, null]);
      says.mockResolvedValue({ sessions, threads });
      later();
      await read();
      // Taken back while its thread worked, and the machine didn't answer since.
      const takenBack = chatOf("taken back");
      holds.place(takenBack.task.id, machine.id, "user");
      later();
      links.setSnapshot(takenBack.link.id, { title: "Planning", status: "working" });
      holds.unplace(takenBack.task.id, "user", { forced: true });

      if (how === "removed") await board.integrations.fleet.remove(machine.id);
      else holds.forgetInstall(fleet.get(machine.id));
      // Shown as idle, as nothing reads it again, but the task waits: the thread was never told to stop.
      expect(links.get(works.link.id)).toMatchObject({ snapshot: { status: "idle" }, syncedAt: null });
      const unlink = how === "removed" ? "(unlink it if it is done)" : "settle, archive or unlink";
      for (const [which, one] of Object.entries({ works, held, unread, takenBack })) {
        expect(live(one), `the chat ${which}`).toContain("may still be at work");
        expect(live(one), `the chat ${which}`).toContain(unlink);
      }
      expect(live(over)).toBeNull();
      expect(links.get(over.link.id)).toMatchObject({ snapshot: { status: "done" } });
      // One that only said it was open would say so for good, and keep the server from moving.
      expect(links.get(own.id)).toMatchObject({ snapshot: { status: "idle", inApp: true }, syncedAt: null });
      asOwner(() => links.remove(works.link.id, "user"));
      expect(live(works)).toBeNull();
    },
  );

  it("lets a thread speak for a session that is asked about in a later page", async () => {
    const { board, runner, planned, engine, linkSession, read } = await setup();
    const { links } = board.services;
    const [task, other] = [planned(), planned()];
    for (let n = 0; n < LINK_STATUS_MAX; n++) {
      const sessionId = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      links.add(
        other.id,
        { agentSession: { harness: "claude-code", sessionId, cwd: "/w", machine: engine } },
        "claude",
      );
    }
    linkSession(task.id);
    links.add(task.id, { t3Thread: { environmentId: "env", threadId: "t", machine: engine } }, "claude");
    const says = vi.spyOn(runner.integrations, "linkStatus").mockImplementation((body) => {
      vi.setSystemTime(Date.now() + 1000);
      return Promise.resolve({
        sessions: body.sessions.map(({ sessionId }) => ({ sessionId, snapshot: { status: "running", inApp: true } })),
        threads: body.threads.map((threadId) => ({
          threadId,
          snapshot: { title: "Planning", status: "done", harness: "claude-code" },
        })),
      });
    });
    later();
    await read();
    expect(says.mock.calls.map(([body]) => [body.sessions.length, body.threads.length])).toEqual([
      [LINK_STATUS_MAX, 1],
      [1, 0],
    ]);
    expect(liveAgent(board.services, task.id)).toBeNull();
  });

  it("holds a task taken back while its thread worked until the machine is read again, whatever it reports", async () => {
    const { board, runner, machine, planned, engine, read } = await setup();
    const { links, holds } = board.services;
    const task = planned();
    const link = links.add(task.id, { t3Thread: { environmentId: "env", threadId: "t", machine: engine } }, "claude");
    holds.place(task.id, machine.id, "user");
    later();
    links.setSnapshot(link.id, { title: "Planning", status: "waiting" });
    holds.unplace(task.id, "user", { forced: true });
    // It stopped nothing and says nothing of it, as for a thread that waits on its subagents.
    holds.gaveUp(task.id, machine.id, { id: "r", stopped: [], left: [], pushed: [], branches: [], kept: [] });
    expect(holds.stillToTell(task.id)).toEqual([]);
    expect(liveAgent(board.services, task.id)).toContain("may still be at work");
    const says = vi.spyOn(runner.integrations, "linkStatus");
    const threadIs = (status: "waiting" | "done") =>
      says.mockResolvedValue({ sessions: [], threads: [{ threadId: "t", snapshot: { title: "Planning", status } }] });
    threadIs("waiting");
    await read();
    expect(liveAgent(board.services, task.id)).toContain("is still waiting on its own work");
    threadIs("done");
    await read();
    expect(liveAgent(board.services, task.id)).toBeNull();
  });
});
