import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskLink } from "@repo/contracts";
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
        lockHolders: () => null,
        descendsFrom: () => false,
        startedAt: () => null,
        cwd: () => null,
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
    ["removed", "unheld"],
    ["replaced", "unheld"],
    ["removed", "held"],
    ["replaced", "held"],
  ] as const)(
    "still holds its task when its machine is %s while its T3 thread works, on a task that is %s",
    async (how, whose) => {
      const { board, runner, machine, planned, engine, linkSession, read } = await setup();
      const { links, holds, tasks, fleet } = board.services;
      const thread = (id: string, taskId: string) =>
        links.add(taskId, { t3Thread: { environmentId: "env", threadId: id, machine: engine } }, "claude");
      const [working, over] = [planned(), planned()];
      const works = thread("works", working.id);
      const done = thread("done", over.id);
      // The chat's own session, at its prompt since.
      const prompt = linkSession(over.id);
      vi.spyOn(runner.integrations, "linkStatus").mockResolvedValue({
        sessions: [{ sessionId: SESSION, snapshot: { status: "idle", inApp: true } }],
        threads: [
          { threadId: "works", snapshot: { title: "Planning", status: "working" } },
          { threadId: "done", snapshot: { title: "Planned", status: "done" } },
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
      expect(links.get(prompt.id)).toMatchObject({ snapshot: { status: "idle" } });
      expect(liveAgent(board.services, working.id)).toContain("may still be at work");
      expect(liveAgent(board.services, over.id)).toBeNull();
      expect(tasks.summary(over.id).links.find((l) => l.id === done.id)).toMatchObject({
        snapshot: { status: "done" },
      });
      asOwner(() => links.remove(works.id, "user"));
      expect(liveAgent(board.services, working.id)).toBeNull();
    },
  );

  it("holds a task taken back until its machine says it stopped, also when that is removed first", async () => {
    const { board, machine, planned, engine } = await setup();
    const { links, holds } = board.services;
    const loseWhileWorking = (id: string) => {
      const task = planned();
      const link = links.add(task.id, { t3Thread: { environmentId: "env", threadId: id, machine: engine } }, "claude");
      holds.place(task.id, machine.id, "user");
      later();
      links.setSnapshot(link.id, { title: "Planning", status: "working" });
      holds.unplace(task.id, "user", { forced: true });
      expect(liveAgent(board.services, task.id)).toContain("may still be at work");
      return task.id;
    };
    const report = { id: "r", stopped: ["Planning"], left: [], pushed: [], branches: [], kept: [] };
    const [stopped, stuck, unanswered] = ["stopped", "stuck", "unanswered"].map(loseWhileWorking) as [
      string,
      string,
      string,
    ];
    holds.gaveUp(stopped, machine.id, report);
    expect(liveAgent(board.services, stopped)).toBeNull();
    holds.gaveUp(stuck, machine.id, { ...report, stopped: [], left: ["Planning (it wouldn't end)"] });
    expect(liveAgent(board.services, stuck)).toContain("may still be at work");
    await board.integrations.fleet.remove(machine.id);
    expect(liveAgent(board.services, unanswered)).toContain("may still be at work");
  });
});
