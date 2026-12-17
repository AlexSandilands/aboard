import { ACTIVITY_READ_OPERATION, EMPTY_TOKEN_USAGE, type ActivityReport } from "@repo/contracts";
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
  it("asks a machine about the sessions, threads and branches of the project's tasks that ran there", () => {
    const { s, project, engine, laptop, task, on } = setup();
    s.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: S1, cwd: "/w/app", machine: on(engine) } },
      "t",
    );
    s.links.add(
      task.id,
      { agentSession: { harness: "codex", sessionId: S2, cwd: "/w/app", machine: on(laptop) } },
      "t",
    );
    s.links.add(task.id, { t3Thread: { environmentId: "env", threadId: "th-1", machine: on(engine) } }, "t");
    const args = s.activity.readArgs(engine.id, project.id);
    expect(args.since).toBeNull();
    expect(args.sessions).toEqual([{ harness: "claude-code", sessionId: S1, cwd: "/w/app", taskId: task.id }]);
    expect(args.threads).toEqual([{ threadId: "th-1", taskId: task.id }]);
    expect(s.activity.readArgs(laptop.id, project.id).sessions).toMatchObject([{ sessionId: S2 }]);
  });

  it("stores the usage a machine read in place of what it sent before and of the run's own output", async () => {
    const { s, project, engine, task, on, repos } = setup();
    s.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: S1, cwd: "/w/app", machine: on(engine) } },
      "t",
    );
    // What a run sent back with its job, before the machine read the session's transcript.
    await s.usage.recordRun({
      harness: "claude-code",
      sessionId: S1,
      runId: "run-1",
      taskId: task.id,
      purpose: "start_planned",
      model: "claude-opus-5-5",
      usage: [{ model: "claude-opus-5-5", tokens: { ...EMPTY_TOKEN_USAGE, output: 999 } }],
      costUsd: 1,
      at: new Date().toISOString(),
    });
    const read = (output: number, readTo: string): ActivityReport => ({
      commits: [],
      readTo,
      usage: [
        {
          taskId: task.id,
          harness: "claude-code",
          sessionId: S1,
          behind: [],
          rows: [
            {
              harness: "claude-code",
              sessionId: S1,
              sourceFile: `${S1}.jsonl`,
              day: "2026-12-17",
              model: "claude-opus-5-5",
              source: "transcript",
              purpose: null,
              tokens: { ...EMPTY_TOKEN_USAGE, input: 10, output },
              reportedCostUsd: null,
            },
          ],
        },
      ],
    });
    const asked = () => s.activity.readArgs(engine.id, project.id);
    s.activity.store(engine.id, project.id, read(5, "2026-12-17T10:00:00.000Z"), asked());
    s.activity.store(engine.id, project.id, read(7, "2026-12-17T11:00:00.000Z"), asked());
    const rows = repos.sessionUsage.rowsForSessions([{ harness: "claude-code", sessionId: S1 }]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "transcript", machineId: engine.id, taskId: null });
    expect(rows[0]!.tokens.output).toBe(7);
    const usage = s.usage.taskUsage(task.id)!;
    expect(usage.tokens.output).toBe(7);
    expect(usage.rows[0]).toMatchObject({ machine: "engine" });
    expect(s.activity.readArgs(engine.id, project.id).since).toBe("2026-12-17T11:00:00.000Z");
  });

  it("stores the usage of a session linked with capitals, which the machine reports lowercased", () => {
    const { s, project, engine, task, on, repos } = setup();
    const link = s.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: S1, cwd: "/w/app", machine: on(engine) } },
      "t",
    );
    // A link written before ids were lowercased as they are linked, as a restore or an import brings one back.
    const linked = S1.toUpperCase();
    const row = repos.links.row(link.id)!;
    repos.links.setRef(link.id, JSON.stringify({ ...JSON.parse(row.ref_json!), sessionId: linked }));
    const asked = s.activity.readArgs(engine.id, project.id);
    expect(asked.sessions).toMatchObject([{ sessionId: linked }]);
    // The runner keys what it read by the lowercased id, as it stores its rows (usage.ts).
    const report: ActivityReport = {
      commits: [],
      readTo: "2026-12-17T10:00:00.000Z",
      usage: [
        {
          taskId: task.id,
          harness: "claude-code",
          sessionId: S1,
          behind: [],
          rows: [
            {
              harness: "claude-code",
              sessionId: S1,
              sourceFile: `${S1}.jsonl`,
              day: "2026-12-17",
              model: "claude-opus-5-5",
              source: "transcript",
              purpose: null,
              tokens: { ...EMPTY_TOKEN_USAGE, input: 10, output: 4 },
              reportedCostUsd: null,
            },
          ],
        },
      ],
    };
    expect(s.activity.store(engine.id, project.id, report, asked)).toBe(true);
    expect(s.usage.taskUsage(task.id)!.tokens.output).toBe(4);
  });

  it("names a task's branches, its Sail runs' among them, to the machine", () => {
    const { s, project, engine, task, repos } = setup();
    const at = new Date().toISOString();
    const run = { id: "3f2a91c0-run", worktreePath: "/w/wt" };
    repos.sailRuns.insert({
      id: run.id,
      automation: "start_planned",
      taskId: task.id,
      projectId: project.id,
      dedupeKey: "k",
      status: "succeeded",
      summary: "",
      dryRun: false,
      runner: "headless",
      sessionId: null,
      threadUrl: null,
      worktreePath: run.worktreePath,
      costUsd: null,
      detail: null,
      exitCode: null,
      error: null,
      deferred: null,
      needsAttention: false,
      dismissedAt: null,
      output: null,
      model: null,
      createdAt: at,
      startedAt: at,
      finishedAt: at,
      updatedAt: at,
    });
    const branches = s.activity.readArgs(engine.id, project.id).branches;
    expect(branches).toEqual({ [`sail/${task.number}-${run.id.slice(0, 8)}`]: task.id });
  });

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

  it("asks within the operation's bounds, so a project with a long branch name is still read", () => {
    const { s, project, engine, task, on, repos } = setup();
    // A pull request whose branch is named longer than the operation takes.
    const pr = s.links.add(task.id, { value: "https://github.com/acme/app/pull/7" }, "t");
    const long = `feat/${"x".repeat(300)}`;
    repos.links.setSnapshot(
      pr.id,
      JSON.stringify({ headRef: long, state: "open", isCrossRepository: false }),
      new Date().toISOString(),
    );
    const pr2 = s.links.add(task.id, { value: "https://github.com/acme/app/pull/8" }, "t");
    repos.links.setSnapshot(
      pr2.id,
      JSON.stringify({ headRef: "feat/short", state: "open", isCrossRepository: false }),
      new Date().toISOString(),
    );
    s.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: S1, cwd: "/w/app", machine: on(engine) } },
      "t",
    );
    const args = s.activity.readArgs(engine.id, project.id);
    expect(args.branches).toEqual({ "feat/short": task.id });
    expect(ACTIVITY_READ_OPERATION.args.safeParse(args).success).toBe(true);
  });
});
