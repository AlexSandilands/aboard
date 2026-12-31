import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentAtWorkOn, type LinkMachine, type LinkStatusReply, type T3ThreadSnapshot } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { asOwner } from "../test/signIn.ts";
import { REPAIR_RETRY_MS } from "./cortex/linkRepair.ts";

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
  it("go to the machine of that name that has the session or thread, and the others stay as they were", async () => {
    const s = await setup();
    s.t3.threads = [{ threadId: "th-1", snapshot: thread() }];
    const found = [s.session(HERE, GONE), s.t3Thread("th-1", GONE)];
    const left = [
      // Its status there is "not running" too, as for any session id.
      s.session(NEVER_HERE, GONE),
      s.t3Thread("th-2", GONE),
      // On a machine of another name.
      s.t3Thread("th-1b", { id: "another-install", name: "shuttle" }),
    ];

    await s.connect();

    expect(s.link(found[0]!.id)).toMatchObject({
      ref: { machine: s.now, cwd: CWD },
      snapshot: { status: "not_running" },
    });
    expect(s.link(found[1]!.id)).toMatchObject({
      ref: { machine: s.now, threadId: "th-1" },
      snapshot: { title: "Ship the thing", status: "done" },
      label: "Ship the thing",
    });
    for (const before of left) expect(s.link(before.id)).toEqual(before);
  });

  it("go there only for the T3 Code that has the thread, when another's has the same id", async () => {
    const s = await setup();
    s.t3.threads = [{ threadId: "th-1", snapshot: thread() }];
    const here = s.t3Thread("th-1", GONE);
    const elsewhere = s.t3Thread("th-1", GONE, "another");
    await s.connect();
    expect(s.link(here.id)).toMatchObject({ ref: { machine: s.now }, snapshot: { title: "Ship the thing" } });
    expect(s.link(elsewhere.id)).toEqual(elsewhere);
  });

  it("go there only for the harness that has the session, when another's has the same id", async () => {
    const s = await setup();
    const claude = s.session(HERE, GONE);
    const codex = s.session(HERE, GONE, "codex");
    await s.connect();
    expect(s.link(claude.id)).toMatchObject({ ref: { machine: s.now }, snapshot: { status: "not_running" } });
    expect(s.link(codex.id)).toEqual(codex);
  });

  it("go there by a run of Sail's only for the harness it ran on, and by one that doesn't say for none", async () => {
    const s = await setup();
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
    };
    // Neither has its history there: only the run says anything.
    runOf(NEVER_HERE, "claude-code");
    const claude = s.session(NEVER_HERE, GONE);
    const codex = s.session(NEVER_HERE, GONE, "codex");
    const unsaid = "8f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f";
    runOf(unsaid, null);
    const either = [s.session(unsaid, GONE), s.session(unsaid, GONE, "codex")];
    await s.connect();
    expect(s.link(claude.id)).toMatchObject({ ref: { machine: s.now }, snapshot: { status: "finished" } });
    for (const left of [codex, ...either]) expect(s.link(left.id)).toEqual(left);
  });

  it("are asked about again once a task is restored by itself, without a new connection", async () => {
    const s = await setup();
    const { id } = s.session(HERE, GONE);
    const dump = s.board.services.backup.dump();
    await s.connect();
    expect(s.link(id)).toMatchObject({ ref: { machine: s.now } });

    asOwner(() => s.board.services.backup.restoreTask(dump, s.task.number, { actor: "user", force: true }));
    expect(s.link(id)).toMatchObject({ ref: { machine: GONE }, snapshot: null });
    s.board.integrations.linkRepair.restored();
    await s.connect();
    expect(s.asks()).toBe(2);
    expect(s.link(id)).toMatchObject({ ref: { machine: s.now }, snapshot: { status: "not_running" } });
  });

  it("look like an agent at work while the machine says so, and are read on until it doesn't", async () => {
    const s = await setup();
    s.t3.threads = [{ threadId: "th-1", snapshot: thread({ status: "working" }) }];
    const { id } = s.t3Thread("th-1", GONE);
    const busy = s.session(HERE, GONE);
    let says: "busy" | "idle" = "busy";
    s.there.mockImplementation(async () => ({
      threads: s.t3.threads!,
      environmentId: "env",
      sessions: [{ sessionId: HERE, harness: "claude-code", snapshot: { status: says, inApp: false }, found: true }],
    }));

    await s.connect();

    expect(s.link(id)).toMatchObject({ ref: { machine: s.now }, snapshot: { status: "working" } });
    expect(s.link(busy.id)).toMatchObject({ ref: { machine: s.now }, snapshot: { status: "busy" } });
    expect(agentAtWorkOn(s.board.services.tasks.summary(s.task.id))).not.toBeNull();

    s.t3.threads = [{ threadId: "th-1", snapshot: thread() }];
    says = "idle";
    await new Promise((r) => setTimeout(r, 5));
    await s.board.integrations.fleetSync.handBackFinished(s.machine.id);
    expect(s.link(id)).toMatchObject({ snapshot: { status: "done" } });
    expect(s.link(busy.id)).toMatchObject({ snapshot: { status: "idle" } });
    expect(agentAtWorkOn(s.board.services.tasks.summary(s.task.id))).toBeNull();
  });

  it("with no machine at all, are asked of this computer's runner alone", async () => {
    const s = await setup();
    const { id } = s.session(HERE);
    await s.connect();
    expect(s.asks()).toBe(0);
    expect(s.link(id)).toMatchObject({ snapshot: null });

    const trust = s.board.services.machineTrust;
    const real = trust.of.bind(trust);
    vi.spyOn(trust, "of").mockImplementation((machine) => ({ ...real(machine), thisComputer: true }));
    s.board.bus.publish({ type: "board.reset" });
    await s.connect();
    expect(s.link(id)).toMatchObject({ ref: { machine: s.now }, snapshot: { status: "not_running" } });
  });

  it("are asked about once per connection, and again later while T3 Code there can't be asked", async () => {
    const s = await setup();
    s.t3.threads = null;
    const { id } = s.t3Thread("th-1", GONE);
    await s.connect();
    await s.connect();
    expect(s.asks()).toBe(1);

    s.t3.threads = [];
    s.clock.now = new Date(s.clock.now.getTime() + REPAIR_RETRY_MS);
    await s.connect();
    expect(s.asks()).toBe(2);
    // Answered in full, and not there: not asked again while it stays connected.
    s.clock.now = new Date(s.clock.now.getTime() + REPAIR_RETRY_MS);
    await s.connect();
    expect(s.asks()).toBe(2);
    expect(s.link(id)).toMatchObject({ ref: { machine: GONE }, snapshot: null });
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
