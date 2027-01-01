import { BOARD_REVIEWER } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { AppError } from "../errors.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";
import { CLOUD_STANDS, withoutComputer } from "./cortex.ts";
import { REVIEW_WATCHDOG_INTERVAL_MS } from "./reviewFallbacks.ts";

// The cortex role: the server in the cloud, with none of the user's folders, terminals or agents.

const codeOf = async (fn: () => unknown): Promise<string | undefined> => {
  try {
    await fn();
  } catch (error) {
    return error instanceof AppError ? error.code : `not an AppError: ${String(error)}`;
  }
  return undefined;
};

const cloud = (integrations = {}) => createTestHarness({ role: "cortex", integrations });

describe("a cloud server's integrations", () => {
  const refused = Object.entries(CLOUD_STANDS).filter(([, stands]) => typeof stands !== "string");

  it.each(refused.map(([name]) => [name]))("%s answers NEEDS_RUNNER", async (name) => {
    const { integrations } = cloud();
    const method = integrations[name as keyof typeof integrations] as (...args: unknown[]) => unknown;
    expect(await codeOf(() => method())).toBe("NEEDS_RUNNER");
  });

  it("keeps what it can do of the ones that partly work", async () => {
    const { integrations, services } = cloud();
    const { id } = services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const task = services.tasks.create({ title: "Task", projectId: id });
    const epic = services.tasks.create({ title: "Epic", projectId: id, kind: "epic" });
    const threadId = "291830e0-c85c-4b9b-be22-95f586487e55";

    expect(await codeOf(() => integrations.resolveLinkInput({ value: threadId }))).toBe("NEEDS_RUNNER");
    const url = "https://github.com/acme/app/pull/3";
    expect(await integrations.resolveLinkInput({ value: url })).toEqual({ input: { value: url } });
    // A session is on a machine only when that machine passed the call on, whatever the input says (ADR 0042).
    const session = {
      harness: "claude-code" as const,
      sessionId: threadId,
      cwd: "/work/app",
      machine: { id: "m1", name: "Laptop" },
    };
    expect(await codeOf(() => integrations.resolveLinkInput({ agentSession: session }))).toBe("NEEDS_RUNNER");
    const { machine: _machine, ...nowhere } = session;
    const passedOn = { fromMachine: true };
    expect(await codeOf(() => integrations.resolveLinkInput({ agentSession: nowhere }, passedOn))).toBe("NEEDS_RUNNER");
    expect(await integrations.resolveLinkInput({ agentSession: session }, passedOn)).toEqual({
      input: { agentSession: session },
    });
    // Made with the server's GitHub App, which isn't connected here (githubApp.cloud.test.ts).
    await expect(integrations.setEpicDelivery(epic.id, "integration", "user")).rejects.toThrow(
      "GitHub isn't connected to this server",
    );
    expect(await codeOf(() => integrations.setEpicDelivery(epic.id, "main", "user"))).toBeUndefined();
    expect(await integrations.t3ThreadUsage(threadId)).toBeNull();

    const thread = services.links.add(task.id, { value: `t3code://threads/${threadId}/${threadId}` }, "user");
    expect(await codeOf(() => integrations.refreshLink(thread.id))).toBe("NEEDS_RUNNER");
  });

  it("reads a session's transcript only on the connected machine it ran on", async () => {
    const { integrations, services } = cloud();
    const { id } = services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const task = services.tasks.create({ title: "Task", projectId: id });
    const sessionId = "291830e0-c85c-4b9b-be22-95f586487e55";
    const ref = { harness: "claude-code" as const, sessionId, cwd: "/work/app" };
    // One that names no machine has its files nowhere Cortex can reach: not found, which a runner can't change.
    expect(await codeOf(() => integrations.readSessionTranscript(ref, 0))).toBe("NOT_FOUND");
    services.links.add(task.id, { agentSession: ref }, "user");
    await expect(integrations.sessionTranscript(task.id, {})).rejects.toThrow(
      "link doesn't record which machine it ran on",
    );
    // One on a machine the board doesn't have can't be asked.
    const elsewhere = { ...ref, machine: { id: crypto.randomUUID(), name: "Laptop" } };
    await expect(integrations.readSessionTranscript(elsewhere, 0)).rejects.toThrow(
      "ran on Laptop, which this board is no longer connected to",
    );
  });

  it("starts no thread without a machine, and gives a session's command to paste where it ran", async () => {
    const { integrations, services } = cloud();
    const { id } = services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const task = services.tasks.create({ title: "Task", projectId: id });
    const start = {
      prompt: "Go",
      modelSelection: { instanceId: "claudeAgent", model: "m", options: [] },
      runtimeMode: "full-access" as const,
      workspace: { mode: "current" as const },
    };
    expect(await codeOf(() => integrations.startT3Thread(task.id, start, "user"))).toBe("NEEDS_RUNNER");
    expect(await codeOf(() => integrations.t3LaunchOptions(task.id))).toBe("NEEDS_RUNNER");
    expect(await codeOf(() => integrations.moveCheck(task.id, "no-machine", "t3"))).toBe("NEEDS_RUNNER");

    const sessionId = "291830e0-c85c-4b9b-be22-95f586487e55";
    const link = services.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId, cwd: "/work/my app" } },
      "user",
    );
    expect(integrations.resumeCommand(link.id, "resume").command).toBe(
      `cd '/work/my app' && claude --resume ${sessionId}`,
    );
  });

  it("can start no process, even by a way its table misses", async () => {
    const ran = vi.fn<() => Promise<never>>(() => Promise.reject(new Error("ran")));
    const given = {
      runGit: ran,
      runAgent: ran,
      sailGit: ran,
      runShell: ran,
      runScript: ran,
      spawnTerminal: ran,
      runGh: ran,
    };
    const without = withoutComputer(given, { gh: false }) as unknown as Record<string, () => Promise<unknown>>;
    const codes = await Promise.all(Object.keys(given).map((name) => codeOf(() => without[name]!())));
    expect(new Set(codes)).toEqual(new Set(["NEEDS_RUNNER"]));
    expect(ran).not.toHaveBeenCalled();
  });
});

describe("a cloud server's backups", () => {
  // A computer's board, whose projects have folders: as a runner's own services keep them.
  const dumpOf = (projects: Array<{ workspaceRoot?: string; repository?: string }>) => {
    const board = createTestHarness({ role: "runner" });
    for (const project of projects) board.services.projects.create({ title: "App", ...project });
    return board.services.backup.dump();
  };
  const restore = (dump: ReturnType<typeof dumpOf>) => {
    const h = cloud();
    h.services.backup.restoreBoard(dump, { attachmentsFrom: null });
    return h.services;
  };

  it("restores a board without folders, whose projects are found by repository", () => {
    const services = restore(dumpOf([{ repository: "github.com/acme/app" }, {}]));
    const found = services.projects.resolveOrCreate({ repository: "git@github.com:acme/app.git" });
    expect(found.created).toBe(false);
  });

  it("refuses a computer's board, and keeps its own", async () => {
    const h = cloud();
    const mine = h.services.projects.create({ repository: "github.com/acme/mine" });
    const shared = { repository: "github.com/acme/app" };
    for (const dump of [dumpOf([{ workspaceRoot: "/home/me/app" }]), dumpOf([shared, shared])]) {
      const code = await codeOf(() => h.services.backup.restoreBoard(dump, { attachmentsFrom: null }));
      expect(code).toBe("VALIDATION");
    }
    expect(h.services.projects.list().map((p) => p.id)).toEqual([mine.id]);
  });
});

describe("a cloud server after a restart", () => {
  it("runs the review watchdog: a board review a restart cut short goes back in the queue, then it ticks", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = createTestHarness({ role: "cortex", pollers: true, integrations: { log: { warn() {}, info() {} } } });
    const s = h.services;
    try {
      s.settings.update({ autoReview: true, providers: [{ id: "claude-code", enabled: true }] });
      const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
      const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
      const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Ship", plan }));
      const machine = s.fleet.add({
        instanceId: "engine-1",
        name: "engine",
        routes: [{ kind: "socket", deviceId: "d" }],
      });
      createRepos(h.db).holds.insert({ taskId: task.id, machineId: machine.id, heldAt: new Date().toISOString() });
      s.tasks.move(task.id, { status: "review" }, "claude");
      const round = s.reviews.list(task.id)[0]!;
      s.reviews.setRoundStatus(round.id, "running", { actor: BOARD_REVIEWER });
      const asked = vi.spyOn(s.reviews, "roundsWithStatus");
      h.integrations.start();
      expect(s.reviews.list(task.id)[0]).toMatchObject({ status: "pending", error: "The board restarted mid-review" });
      asked.mockClear();
      vi.advanceTimersByTime(REVIEW_WATCHDOG_INTERVAL_MS);
      expect(asked.mock.calls.map(([status]) => status)).toContain("pending");
    } finally {
      h.integrations.stop();
      vi.useRealTimers();
    }
  });

  it("leaves the review watchdog to Cortex: a runner keeps no rounds", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = createTestHarness({ role: "runner", pollers: true, integrations: { log: { warn() {}, info() {} } } });
    try {
      const asked = vi.spyOn(h.services.reviews, "roundsWithStatus");
      h.integrations.start();
      vi.advanceTimersByTime(REVIEW_WATCHDOG_INTERVAL_MS * 2);
      expect(asked).not.toHaveBeenCalled();
    } finally {
      h.integrations.stop();
      vi.useRealTimers();
    }
  });

  it("runs its timers without any of them asking for a computer", async () => {
    const warn = vi.fn<(...args: unknown[]) => void>();
    const error = vi.spyOn(console, "error");
    const h = createTestHarness({ role: "cortex", pollers: true, integrations: { log: { warn } } });
    const { id } = h.services.projects.create({ repository: "github.com/acme/app" });
    h.services.tasks.create({ title: "Task", projectId: id });
    h.integrations.start();
    h.integrations.sailPass();
    // Long enough for what starts at once to have asked.
    await new Promise((resolve) => setTimeout(resolve, 50));
    h.integrations.stop();
    const said = [...warn.mock.calls, ...error.mock.calls].flat().map(String);
    expect(said.filter((line) => line.includes("needs a runner"))).toEqual([]);
    error.mockRestore();
  });
});
