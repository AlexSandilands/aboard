import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LinkMachine, type LinkStatusReply, type T3ThreadSnapshot } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { asOwner } from "../test/signIn.ts";

// Links that name a machine this server doesn't have, as a bring leaves them (docs/features/agent-sessions.md).

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
  vi.restoreAllMocks();
});

const GONE: LinkMachine = { id: "the-old-install", name: "engine" };
const HERE = "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f";
const NEVER_HERE = "7f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f";
const CWD = "/work/app";
const LINK_STATUS = "/fleet/links/status";

const thread = (over: Partial<T3ThreadSnapshot> = {}): T3ThreadSnapshot => ({
  title: "Ship the thing",
  status: "done",
  settled: false,
  archived: false,
  lastActivityAt: "2026-01-04T10:00:00.000Z",
  model: null,
  branch: null,
  ...over,
});

async function setup() {
  const claudeDir = mkdtempSync(join(tmpdir(), "claude-"));
  cleanups.push(() => rmSync(claudeDir, { recursive: true, force: true }));
  mkdirSync(join(claudeDir, "sessions"), { recursive: true });
  mkdirSync(join(claudeDir, "projects", "-work-app"), { recursive: true });
  // The transcript of a session that ended.
  writeFileSync(join(claudeDir, "projects", "-work-app", `${HERE}.jsonl`), "{}\n");
  const none = join(claudeDir, "none");
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    runnerSessionDirs: {
      claudeDir,
      copilotDir: none,
      antigravityDir: none,
      antigravityAppDir: none,
      codexHome: none,
    },
  });
  cleanups.push(pair.stop);
  const { board, runner, machine } = pair;
  const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Old work" }));
  /** The threads the runner's T3 Code has; null while it can't be asked. */
  const t3: { threads: LinkStatusReply["threads"] | null } = { threads: [] };
  const real = runner.integrations.linkStatus.bind(runner.integrations);
  const there = vi.spyOn(runner.integrations, "linkStatus").mockImplementation(async (request) => {
    const { threadsUnread: _none, ...reply } = await real(request);
    if (!t3.threads) return { ...reply, threads: [], threadsUnread: true };
    return { ...reply, environmentId: "env", threads: t3.threads.filter((t) => request.threads.includes(t.threadId)) };
  });
  const session = (sessionId: string, on?: LinkMachine, harness: "claude-code" | "codex" = "claude-code") =>
    board.services.links.add(
      task.id,
      { agentSession: { harness, sessionId, cwd: CWD, ...(on ? { machine: on } : {}) } },
      "claude",
    );
  const t3Thread = (threadId: string, on?: LinkMachine, environmentId = "env") =>
    board.services.links.add(
      task.id,
      { t3Thread: { environmentId, threadId, ...(on ? { machine: on } : {}) } },
      "claude",
    );
  const connect = async () => {
    board.integrations.linkRepair.connected(machine.id);
    await board.integrations.linkRepair.idle();
  };
  const asks = () => pair.net.sent.filter((r) => r.path === LINK_STATUS).length;
  const link = (id: string) => board.services.links.get(id);
  const now = { id: runner.instanceId, name: "engine" };
  return { ...pair, task, t3, there, session, t3Thread, connect, asks, link, now };
}

describe("links that name a machine this server doesn't have", () => {
  it("go to the machine of that name that has the very session or thread, and the others stay as they were", async () => {
    const s = await setup();
    s.t3.threads = [{ threadId: "th-1", snapshot: thread() }];
    // Runs of Sail's there whose sessions have no history left: one says which harness it ran on, one doesn't.
    const { sail } = s.runner.services;
    const runOf = (sessionId: string, provider: string | null) => {
      const run = sail.record({
        automation: "test",
        candidate: { dedupeKey: sessionId, summary: "go" },
        dryRun: false,
      })!;
      sail.start(run.id);
      const model = provider ? { provider, model: null, effort: null, source: "default" } : null;
      sail.update(run.id, { runner: "headless", sessionId, model });
      sail.finish(run.id, {});
      return sessionId;
    };
    const ran = runOf("8f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f", "claude-code");
    const unsaid = runOf("9f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f", null);
    const session = s.session(HERE, GONE);
    const t3Thread = s.t3Thread("th-1", GONE);
    const ofRun = s.session(ran, GONE);
    const left = {
      // Its status there is "not running" too, as for any session id.
      "a session never there": s.session(NEVER_HERE, GONE),
      "a thread never there": s.t3Thread("th-2", GONE),
      "on a machine of another name": s.t3Thread("th-1b", { id: "another-install", name: "shuttle" }),
      "another T3 Code's thread of the same id": s.t3Thread("th-1", GONE, "another"),
      "another harness's session of the same id": s.session(HERE, GONE, "codex"),
      "another harness's session of a run's id": s.session(ran, GONE, "codex"),
      "a session of a run that doesn't say its harness": s.session(unsaid, GONE),
      "the other harness's of that run": s.session(unsaid, GONE, "codex"),
    };

    await s.connect();

    expect(s.link(session.id)).toMatchObject({
      ref: { machine: s.now, cwd: CWD },
      snapshot: { status: "not_running" },
    });
    expect(s.link(t3Thread.id)).toMatchObject({
      ref: { machine: s.now, threadId: "th-1" },
      snapshot: { title: "Ship the thing", status: "done" },
      label: "Ship the thing",
    });
    expect(s.link(ofRun.id)).toMatchObject({ ref: { machine: s.now }, snapshot: { status: "finished" } });
    for (const [which, before] of Object.entries(left)) expect(s.link(before.id), `the link ${which}`).toEqual(before);
  });

  it("keep what an agent linked while the machine was asked", async () => {
    const s = await setup();
    s.t3.threads = [{ threadId: "th-1", snapshot: thread() }];
    const { id } = s.t3Thread("th-1", GONE);
    const newer = { id: "a-third-install", name: "engine" };
    s.net.answering = async (path) => {
      if (path === LINK_STATUS) s.t3Thread("th-1", newer);
    };
    await s.connect();
    s.net.answering = null;
    expect(s.link(id)).toMatchObject({ ref: { machine: newer }, snapshot: null });
  });
});
