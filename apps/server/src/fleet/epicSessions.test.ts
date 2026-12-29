import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskLink } from "@repo/contracts";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { asOwner } from "../test/signIn.ts";

// An epic's own sessions and threads: no machine holds an epic, so the machine their links name is asked about them
// (docs/features/fleet.md#tasks-on-a-machine-of-cortex).

const stops: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const stop of stops.splice(0).toReversed()) await stop();
});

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
  const linkSession = () =>
    links.add(
      epic.id,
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
  return { ...pair, epic, engine, linkSession, says, statusOf, read };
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
