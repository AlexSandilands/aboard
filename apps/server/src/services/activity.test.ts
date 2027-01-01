import { EMPTY_TOKEN_USAGE, type ActivityReport } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { createTestHarness } from "../test/harness.ts";

// The board's side of activity reports (docs/features/stats.md#commits, token-usage.md#on-a-connected-machine): what
// a machine is asked about, and what its answer becomes.

const S1 = "709f26ed-ce2f-4449-b7eb-3bb01f89f268";
const S2 = "809f26ed-ce2f-4449-b7eb-3bb01f89f268";
const plan = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };

function setup() {
  const h = createTestHarness();
  const s = h.services;
  const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
  const engine = s.fleet.add({ instanceId: "engine-1", name: "engine", routes: [{ kind: "socket", deviceId: "d1" }] });
  const laptop = s.fleet.add({ instanceId: "laptop-1", name: "laptop", routes: [{ kind: "socket", deviceId: "d2" }] });
  const task = s.tasks.create({ projectId: project.id, title: "Build it", plan });
  const on = (machine: { instanceId: string; name: string }) => ({ id: machine.instanceId, name: machine.name });
  return { h, s, project, engine, laptop, task, on, repos: createRepos(h.db) };
}

describe("activity reports on the board", () => {
  it("stores only what it asked the machine about, as a machine may not be its owner's", async () => {
    const { h, s, project, engine, laptop, task, on, repos } = setup();
    const other = s.tasks.create({ projectId: project.id, title: "Elsewhere", plan });
    s.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: S1, cwd: "/w/app", machine: on(engine) } },
      "t",
    );
    // A session that ran on the laptop, with a run's usage the board stored itself.
    s.links.add(
      other.id,
      { agentSession: { harness: "claude-code", sessionId: S2, cwd: "/w/app", machine: on(laptop) } },
      "t",
    );
    s.links.add(task.id, { t3Thread: { environmentId: "env", threadId: "th-1", machine: on(engine) } }, "t");
    await s.usage.recordRun({
      harness: "claude-code",
      sessionId: S2,
      runId: "run-2",
      taskId: other.id,
      purpose: "start_planned",
      model: "claude-opus-5-5",
      usage: [{ model: "claude-opus-5-5", tokens: { ...EMPTY_TOKEN_USAGE, output: 5 } }],
      costUsd: 1,
      at: new Date().toISOString(),
    });
    const row = (sessionId: string) => ({
      harness: "claude-code" as const,
      sessionId,
      sourceFile: `${sessionId}.jsonl`,
      day: "2026-12-17",
      model: "claude-opus-5-5",
      source: "transcript" as const,
      purpose: null,
      tokens: { ...EMPTY_TOKEN_USAGE, input: 10 },
      reportedCostUsd: null,
    });
    const hash = (n: number) => n.toString(16).padStart(40, "0");
    const commit = (n: number, branch: string, over: Partial<ActivityReport["commits"][number]> = {}) => ({
      hash: hash(n),
      patchId: hash(n + 100),
      authoredAt: "2026-12-17T09:00:00.000Z",
      branch,
      taskId: other.id,
      subject: `c${n}`,
      replaces: null,
      ...over,
    });
    const asked = { ...s.activity.readArgs(engine.id, project.id), branches: { "feat/build": task.id } };
    // A branch named as one of Object's own keys is no task's.
    const named = (n: number, branch: string) => commit(n, branch, { taskId: null });
    // The laptop's own commit, which the engine will claim to have amended.
    s.activity.store(
      laptop.id,
      project.id,
      { commits: [commit(1, "main")], usage: [], readTo: "2026-12-17T09:00:00.000Z" },
      { ...s.activity.readArgs(laptop.id, project.id), branches: {} },
    );
    s.activity.store(
      engine.id,
      project.id,
      {
        readTo: "2026-12-17T10:00:00.000Z",
        commits: [
          commit(2, "feat/build"),
          commit(3, "scratch"),
          commit(4, "feat/build", { replaces: hash(1) }),
          named(5, "constructor"),
        ],
        usage: [
          // Asked about, but carrying a row of the laptop's session too.
          { taskId: task.id, harness: "claude-code", sessionId: S1, behind: [], rows: [row(S1), row(S2)] },
          // Never asked about.
          { taskId: other.id, harness: "claude-code", sessionId: S2, behind: [], rows: [row(S2)] },
          // A thread claiming the laptop's session as one of its own.
          {
            taskId: task.id,
            harness: "t3",
            sessionId: "th-1",
            behind: [{ harness: "claude-code", sessionId: S2 }],
            rows: [row(S2)],
          },
        ],
      },
      asked,
    );
    const commits = h.db
      .prepare("SELECT hash, task_id AS taskId, machine_id AS machineId FROM machine_commits ORDER BY hash")
      .all();
    expect(commits).toEqual([
      // The laptop's commit stays: the engine's amend can only replace one of its own.
      { hash: hash(1), taskId: null, machineId: laptop.id },
      // The task is the one the board named the branch for, or none.
      { hash: hash(2), taskId: task.id, machineId: engine.id },
      { hash: hash(3), taskId: null, machineId: engine.id },
      { hash: hash(4), taskId: task.id, machineId: engine.id },
      { hash: hash(5), taskId: null, machineId: engine.id },
    ]);
    // The engine's session is stored; the laptop's keeps the run's own row, and isn't put behind the thread.
    const rows = repos.sessionUsage.rowsForSessions([
      { harness: "claude-code", sessionId: S1 },
      { harness: "claude-code", sessionId: S2 },
    ]);
    expect(rows.map((r) => [r.sessionId, r.source, r.machineId ?? null])).toEqual(
      expect.arrayContaining([
        [S1, "transcript", engine.id],
        [S2, "run_output", null],
      ]),
    );
    expect(rows).toHaveLength(2);
    expect(repos.sessionUsage.threadSessions("th-1")).toEqual([]);
  });

  it("stores nothing of a read asked from a place no longer the stored one: a restore cleared it meanwhile", () => {
    const { h, s, project, engine } = setup();
    const hash = (n: number) => n.toString(16).padStart(40, "0");
    const commit = (n: number) => ({
      hash: hash(n),
      patchId: hash(n + 100),
      authoredAt: "2026-12-17T09:00:00.000Z",
      branch: "main",
      taskId: null,
      subject: `c${n}`,
      replaces: null,
    });
    const first = s.activity.readArgs(engine.id, project.id);
    expect(
      s.activity.store(
        engine.id,
        project.id,
        { commits: [commit(1)], usage: [], readTo: "2026-12-17T09:00:00.000Z" },
        first,
      ),
    ).toBe(true);
    const second = s.activity.readArgs(engine.id, project.id);
    expect(second.since).toBe("2026-12-17T09:00:00.000Z");
    // A restore lands while that read is out: it clears where every machine stopped.
    h.db.exec("DELETE FROM activity_watermarks");
    const late = { commits: [commit(2)], usage: [], readTo: "2026-12-17T10:00:00.000Z" };
    expect(s.activity.store(engine.id, project.id, late, second)).toBe(false);
    expect(s.activity.readArgs(engine.id, project.id).since).toBeNull();
    expect(h.db.prepare("SELECT hash FROM machine_commits").all()).toEqual([{ hash: hash(1) }]);
  });
});
