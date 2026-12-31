import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LINK_STATUS_MAX, type T3ThreadSnapshot, type TaskLink } from "@repo/contracts";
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

describe("an epic's own sessions on a machine", () => {
  it("are read by the board by itself, as they work and once they stop", async () => {
    const { board, linkSession, says, statusOf } = await setup();
    const link = linkSession();
    says("busy");
    board.integrations.fleetSync.start();
    await vi.waitFor(() => expect(statusOf(link)).toBe("busy"), { timeout: 10_000 });
    says("idle");
    await vi.waitFor(() => expect(statusOf(link)).toBe("idle"), { timeout: 10_000 });
  });

  it("are read with the epic's T3 threads", async () => {
    const { board, runner, epic, engine, read } = await setup();
    const link = board.services.links.add(
      epic.id,
      { t3Thread: { environmentId: "env", threadId: "thread-1", machine: engine } },
      "claude",
    );
    const answer = (status: "working" | "done") =>
      vi.spyOn(runner.integrations, "linkStatus").mockResolvedValue({
        sessions: [],
        threads: [{ threadId: "thread-1", snapshot: { title: "Orchestrating", status } }],
      });
    for (const status of ["working", "done"] as const) {
      answer(status);
      await read();
      expect(board.services.links.get(link.id)).toMatchObject({ snapshot: { status } });
    }
  });

  it("leave the rest of a read alone when one is unlinked meanwhile", async () => {
    const { board, runner, epic, engine, linkSession, read, statusOf } = await setup();
    const gone = linkSession();
    const other = SESSION.replace(/.$/, "0");
    const stays = board.services.links.add(
      epic.id,
      { agentSession: { harness: "claude-code", sessionId: other, cwd: "/w", machine: engine } },
      "claude",
    );
    vi.spyOn(runner.integrations, "linkStatus").mockImplementation(() => {
      board.services.links.remove(gone.id, "user");
      const snapshot = { status: "busy", inApp: false } as const;
      return Promise.resolve({ sessions: [SESSION, other].map((sessionId) => ({ sessionId, snapshot })), threads: [] });
    });
    await read();
    expect(statusOf(stays)).toBe("busy");
  });

  it("are read once more after the epic is archived, so none is left at work", async () => {
    const { board, epic, linkSession, says, statusOf, read, net } = await setup();
    const link = linkSession();
    says("busy");
    await read();
    board.services.tasks.update(epic.id, { archived: true }, "user");
    says("idle");
    await read();
    expect(statusOf(link)).toBe("idle");
    const asked = net.sent.length;
    await read();
    expect(net.sent).toHaveLength(asked);
  });

  it("no longer say they work once the machine is removed", async () => {
    const { board, machine, linkSession, says, statusOf, read } = await setup();
    const link = linkSession();
    says("busy");
    await read();
    expect(statusOf(link)).toBe("busy");
    await board.integrations.fleet.remove(machine.id);
    expect(statusOf(link)).toBe("unknown");
  });
});

describe("a planning chat on a machine that doesn't hold its Planned task", () => {
  it("is read by the machine its link names, so the board learns that its turn is over", async () => {
    const { board, planned, linkSession, says, statusOf, read } = await setup();
    const task = planned();
    expect(board.services.tasks.summary(task.id)).toMatchObject({ status: "planned" });
    expect(board.services.holds.get(task.id)).toBeNull();
    const link = linkSession(task.id);
    says("busy");
    await read();
    expect(statusOf(link)).toBe("busy");
    says("idle");
    await read();
    expect(statusOf(link)).toBe("idle");
  });

  it("is read on after the task left Planned while it says it works, and no more once it is quiet", async () => {
    const { board, planned, linkSession, says, statusOf, read, net } = await setup();
    const task = planned();
    const link = linkSession(task.id);
    says("busy");
    await read();
    asOwner(() => board.services.tasks.move(task.id, { status: "backlog" }, "user"));
    says("idle");
    await read();
    expect(statusOf(link)).toBe("idle");
    const asked = net.sent.length;
    await read();
    expect(net.sent).toHaveLength(asked);
  });

  it("is asked about once when the machine holds the task too", async () => {
    const { board, runner, machine, planned, linkSession, says, read } = await setup();
    const task = planned();
    linkSession(task.id);
    says("busy");
    board.services.holds.place(task.id, machine.id, "user");
    const status = vi.spyOn(runner.integrations, "linkStatus");
    await read();
    expect(status.mock.calls.flatMap(([body]) => body.sessions)).toHaveLength(1);
  });

  it.each([
    ["removed", "unheld", "idle"],
    ["replaced", "unheld", "idle"],
    ["removed", "held", "idle"],
    ["replaced", "held", "running"],
    ["removed", "unheld", "running"],
  ] as const)(
    "still holds its task when its machine is %s while its T3 thread works, on a task that is %s, beside a finished chat whose session says %s",
    async (how, whose, says) => {
      const { board, runner, machine, planned, engine, linkSession, read } = await setup();
      const { links, holds, tasks, fleet } = board.services;
      const thread = (id: string, taskId: string) =>
        links.add(taskId, { t3Thread: { environmentId: "env", threadId: id, machine: engine } }, "claude");
      const [working, over] = [planned(), planned()];
      const works = thread("works", working.id);
      const done = thread("done", over.id);
      // The chat's own session, which says no more than its thread does.
      const own = linkSession(over.id);
      vi.spyOn(runner.integrations, "linkStatus").mockResolvedValue({
        sessions: [{ sessionId: SESSION, snapshot: { status: says, inApp: true } }],
        threads: [
          { threadId: "works", snapshot: { title: "Planning", status: "working" } },
          { threadId: "done", snapshot: { title: "Planned", status: "done", harness: "claude-code" } },
        ],
      });
      if (whose === "held") for (const t of [working, over]) holds.place(t.id, machine.id, "user");
      // Long enough after they were linked for a session's idle to count.
      later();
      await read();
      expect(liveAgent(board.services, working.id)).toContain("is still working");
      expect(liveAgent(board.services, over.id)).toBeNull();
      if (how === "removed") await board.integrations.fleet.remove(machine.id);
      else holds.forgetInstall(fleet.get(machine.id));
      // Shown as idle, as nothing reads it again, but the task waits: the thread was never told to stop.
      expect(links.get(works.id)).toMatchObject({ snapshot: { status: "idle" }, syncedAt: null });
      // One that only said it was open would say so for good, and keep the server from moving.
      expect(links.get(own.id)).toMatchObject({
        snapshot: { status: "idle", inApp: true },
        ...(says === "running" ? { syncedAt: null } : {}),
      });
      expect(liveAgent(board.services, working.id)).toContain(
        how === "removed" ? "(unlink it if it is done)" : "settle, archive or unlink",
      );
      expect(liveAgent(board.services, working.id)).toContain("may still be at work");
      expect(liveAgent(board.services, over.id)).toBeNull();
      expect(tasks.summary(over.id).links.find((l) => l.id === done.id)).toMatchObject({
        snapshot: { status: "done" },
      });
      asOwner(() => links.remove(works.id, "user"));
      expect(liveAgent(board.services, working.id)).toBeNull();
    },
  );

  /** A chat that was over, and which the user went on in while its T3 Code can't be asked: only its thread could say so. */
  const wentOnUnread = async () => {
    const pair = await setup();
    const { board, runner, planned, engine, linkSession, read } = pair;
    const task = planned();
    board.services.links.add(task.id, { t3Thread: { environmentId: "env", threadId: "t", machine: engine } }, "claude");
    linkSession(task.id);
    const says = vi.spyOn(runner.integrations, "linkStatus");
    const sessions = [{ sessionId: SESSION, snapshot: { status: "running" as const, inApp: true } }];
    const threads = [
      { threadId: "t", snapshot: { title: "Planning", status: "done" as const, harness: "claude-code" as const } },
    ];
    const threadsRead = (can: boolean) =>
      says.mockResolvedValue(can ? { sessions, threads } : { sessions, threads: [], threadsUnread: true });
    threadsRead(true);
    later();
    await read();
    expect(liveAgent(board.services, task.id)).toBeNull();
    threadsRead(false);
    later();
    await read();
    expect(liveAgent(board.services, task.id)).toContain("may still be at work");
    return { ...pair, task, threadsRead };
  };

  it("holds its task while T3 Code can't be asked and its session is open, until the thread is read again", async () => {
    const { board, read, task, threadsRead } = await wentOnUnread();
    threadsRead(true);
    await read();
    expect(liveAgent(board.services, task.id)).toBeNull();
  });

  it("goes on holding its task when the machine is removed while T3 Code can't be asked", async () => {
    const { board, machine, task } = await wentOnUnread();
    await board.integrations.fleet.remove(machine.id);
    expect(liveAgent(board.services, task.id)).toContain("(unlink it if it is done)");
  });

  /** A planning chat linked by its thread, beside a session at its prompt or not, both read as over; and its machine's answers. */
  const chatOver = async (withSession: boolean) => {
    const pair = await setup();
    const { board, runner, planned, engine, linkSession, read } = pair;
    const task = planned();
    const link = board.services.links.add(
      task.id,
      { t3Thread: { environmentId: "env", threadId: "t", machine: engine } },
      "antigravity",
    );
    if (withSession) linkSession(task.id);
    const says = vi.spyOn(runner.integrations, "linkStatus");
    const sessions = withSession ? [{ sessionId: SESSION, snapshot: { status: "idle" as const, inApp: false } }] : [];
    const threadIs = (over: Partial<T3ThreadSnapshot> = {}) =>
      says.mockResolvedValue({
        sessions,
        threads: [{ threadId: "t", snapshot: { title: "Planning", status: "done", harness: "antigravity", ...over } }],
        environmentId: "env",
      });
    const readLater = async () => {
      later();
      await read();
    };
    threadIs();
    await readLater();
    expect(liveAgent(board.services, task.id)).toBeNull();
    const syncedAt = () => board.services.links.get(link.id).syncedAt;
    return { ...pair, task, link, says, sessions, threadIs, readLater, syncedAt };
  };
  type Answers = Awaited<ReturnType<typeof chatOver>>;

  /** The ways a machine that is connected fails to say what a thread does. */
  const UNREAD: Array<[string, (chat: Answers) => void]> = [
    [
      "its T3 Code can't be asked",
      ({ says, sessions }) => says.mockResolvedValue({ sessions, threads: [], threadsUnread: true }),
    ],
    [
      "another T3 Code answers there",
      ({ says, sessions }) => says.mockResolvedValue({ sessions, threads: [], environmentId: "other" }),
    ],
    [
      "an older runner leaves the thread out",
      ({ says, sessions }) => says.mockResolvedValue({ sessions, threads: [] }),
    ],
    ["the whole answer fails", ({ says }) => says.mockRejectedValue(new Error("boom"))],
  ];

  it.each(
    UNREAD.flatMap(([why, unread]) => [
      { why, unread, beside: "by itself", withSession: false },
      { why, unread, beside: "beside an idle session", withSession: true },
    ]),
  )("holds its task by its thread $beside while $why, until the thread is read again", async (c) => {
    const chat = await chatOver(c.withSession);
    const { board, task, threadIs, readLater } = chat;
    c.unread(chat);
    await readLater();
    expect(liveAgent(board.services, task.id)).toContain('thread "Planning" on engine may still be at work');
    // It had gone on working meanwhile.
    threadIs({ status: "working" });
    await readLater();
    expect(liveAgent(board.services, task.id)).toContain("is still working");
    c.unread(chat);
    await readLater();
    expect(liveAgent(board.services, task.id)).toContain("is still working");
    threadIs();
    await readLater();
    expect(liveAgent(board.services, task.id)).toBeNull();
  });

  it("holds its task by a session alone while its machine's answers fail", async () => {
    const { board, planned, linkSession, says, read, runner } = await setup();
    const task = planned();
    linkSession(task.id);
    says("idle");
    later();
    await read();
    expect(liveAgent(board.services, task.id)).toBeNull();
    const status = vi.spyOn(runner.integrations, "linkStatus").mockRejectedValueOnce(new Error("boom"));
    later();
    await read();
    expect(liveAgent(board.services, task.id)).toContain("may still be at work");
    expect(status).toHaveBeenCalledOnce();
    later();
    await read();
    expect(liveAgent(board.services, task.id)).toBeNull();
  });

  describe.each(["idle", "running", "not_running"] as const)("whose session in T3 Code last read %s", (status) => {
    const wentOn = async (over: Partial<T3ThreadSnapshot>) => {
      const { board, runner, planned, engine, linkSession, read } = await setup();
      const task = planned();
      board.services.links.add(
        task.id,
        { t3Thread: { environmentId: "env", threadId: "t", machine: engine } },
        "claude",
      );
      const session = linkSession(task.id);
      const says = vi.spyOn(runner.integrations, "linkStatus");
      const threads = [
        {
          threadId: "t",
          snapshot: { title: "Planning", status: "done" as const, harness: "claude-code" as const, ...over },
        },
      ];
      const sessionIs = (now: "idle" | "running" | "not_running" | "busy", inApp = true) =>
        says.mockResolvedValue({
          sessions: [{ sessionId: SESSION, snapshot: { status: now, inApp } }],
          threads,
          environmentId: "env",
        });
      const readLater = async () => {
        later();
        await read();
        return liveAgent(board.services, task.id);
      };
      sessionIs(status);
      expect(await readLater()).toBeNull();
      const linkNow = () => board.services.links.get(session.id);
      return { says, threads, sessionIs, readLater, linkNow };
    };

    it("holds its task beside a settled thread while the whole answer fails", async () => {
      const { says, sessionIs, readLater, linkNow } = await wentOn({ settled: true });
      says.mockRejectedValue(new Error("boom"));
      expect(await readLater()).toContain("Claude Code session on engine may still be at work");
      expect(linkNow()).toMatchObject({ snapshot: { status: "unknown" } });
      // The user had resumed it in a terminal.
      sessionIs("busy", false);
      expect(await readLater()).toContain("is still working");
      sessionIs(status);
      expect(await readLater()).toBeNull();
    });

    it("holds its task beside a done thread that is read while the session is left out", async () => {
      const { says, threads, sessionIs, readLater } = await wentOn({});
      says.mockResolvedValue({ sessions: [], threads, environmentId: "env" });
      expect(await readLater()).toContain("Claude Code session on engine may still be at work");
      sessionIs(status);
      expect(await readLater()).toBeNull();
    });
  });

  it("is free of a thread that couldn't be read once it is unlinked", async () => {
    const chat = await chatOver(false);
    UNREAD[0]![1](chat);
    await chat.readLater();
    expect(liveAgent(chat.board.services, chat.task.id)).toContain("may still be at work");
    asOwner(() => chat.board.services.links.remove(chat.link.id, "user"));
    expect(liveAgent(chat.board.services, chat.task.id)).toBeNull();
  });

  it.each([{ settled: true }, { archived: true }])(
    "leaves a thread that is %o done while its T3 Code can't be asked",
    async (over) => {
      const chat = await chatOver(false);
      chat.threadIs(over);
      await chat.readLater();
      UNREAD[0]![1](chat);
      await chat.readLater();
      expect(liveAgent(chat.board.services, chat.task.id)).toBeNull();
    },
  );

  it("keeps the last word of a thread its T3 Code no longer has", async () => {
    const { board, task, says, readLater } = await chatOver(false);
    says.mockResolvedValue({ sessions: [], threads: [], environmentId: "env" });
    await readLater();
    expect(liveAgent(board.services, task.id)).toBeNull();
  });

  it("keeps the last word of a thread on a machine that went away", async () => {
    const { board, task, net, readLater } = await chatOver(false);
    net.up = false;
    await readLater();
    expect(liveAgent(board.services, task.id)).toBeNull();
  });

  it("tells open boards once that its thread can't be read, however often that fails", async () => {
    const chat = await chatOver(false);
    UNREAD[0]![1](chat);
    const events: string[] = [];
    stops.push(chat.board.bus.subscribe((event) => void events.push(event.type)));
    await chat.readLater();
    expect(chat.syncedAt()).toBeNull();
    expect(events).toContain("task.upserted");
    events.length = 0;
    await chat.readLater();
    expect(events).toEqual([]);
  });

  it("leaves a thread that can't be read as it is on a task that isn't Planned", async () => {
    const chat = await chatOver(false);
    const { board, task, machine, syncedAt } = chat;
    board.services.holds.place(task.id, machine.id, "user");
    asOwner(() => board.services.tasks.move(task.id, { status: "in_progress" }, "user"));
    const before = syncedAt();
    UNREAD[0]![1](chat);
    await chat.readLater();
    expect(syncedAt()).toBe(before);
  });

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

  it("holds a task taken back from a machine that is removed before it answers", async () => {
    const { board, machine, planned, engine } = await setup();
    const { links, holds } = board.services;
    const task = planned();
    const link = links.add(task.id, { t3Thread: { environmentId: "env", threadId: "t", machine: engine } }, "claude");
    holds.place(task.id, machine.id, "user");
    later();
    links.setSnapshot(link.id, { title: "Planning", status: "working" });
    holds.unplace(task.id, "user", { forced: true });
    await board.integrations.fleet.remove(machine.id);
    expect(liveAgent(board.services, task.id)).toContain("may still be at work");
  });
});
