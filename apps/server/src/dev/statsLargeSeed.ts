import type { Db } from "../db/database.ts";
import type { Services } from "../services/types.ts";
import { seedLarge } from "./largeSeed.ts";

// The `large` board grown to a year of use, with everything Stats reads: for measuring how fast it opens
// (docs/features/stats.md#how-fast-it-opens). Made-up, and deterministic apart from ids and the current time.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const YEAR = 364 * DAY;
const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
const LARGE_STATS = { tasks: 500, logbookEntries: 60_000, runs: 8_000, commits: 8_000 };
export type LargeStatsSize = typeof LARGE_STATS;

export function seedLargeStats(s: Services, db: Db, size: LargeStatsSize = LARGE_STATS): void {
  const now = Date.now();
  seedLarge(s, db, { tasks: size.tasks, logbookEntries: size.logbookEntries, runs: size.runs });
  const at = (ms: number) => new Date(ms).toISOString();
  const day = (ms: number) => at(ms).slice(0, 10);
  const id = (kind: number, n: number) => `0000000${kind}-0000-4000-9000-${String(n).padStart(12, "0")}`;
  const machines = s.fleet.list().map((m) => m.id);
  const tasks = db.prepare("SELECT id, project_id AS projectId, status, kind FROM tasks ORDER BY number").all() as {
    id: string;
    projectId: string;
    status: string;
    kind: string;
  }[];

  // Each task's life: created anywhere in the year, picked up, reviewed and finished over the next days.
  db.exec("DELETE FROM logbook_entries WHERE type = 'status_changed'");
  const event = db.prepare(
    "INSERT INTO logbook_entries (task_id, at, actor, type, payload_json) VALUES (?, ?, 'claude-code', ?, ?)",
  );
  const setTask = db.prepare(
    "UPDATE tasks SET created_at = ?, updated_at = ?, status_changed_at = ?, suggested_tier = ? WHERE id = ?",
  );
  const setCreated = db.prepare("UPDATE logbook_entries SET at = ? WHERE task_id = ? AND type = 'created'");
  // The plan's other events, over the time the task was worked on.
  const setWork = db.prepare(
    `UPDATE logbook_entries SET at = strftime('%Y-%m-%dT%H:%M:%fZ', ? + (id % 997) * ? / 997.0, 'unixepoch')
     WHERE task_id = ? AND type <> 'created'`,
  );
  const setPr = db.prepare("UPDATE task_links SET pr_changes_json = ? WHERE task_id = ? AND kind = 'pr'");
  const setLinks = db.prepare("UPDATE task_links SET created_at = ? WHERE task_id = ?");
  const link = db.prepare(
    `INSERT INTO task_links (id, task_id, kind, url, label, ref_json, created_at) VALUES (?, ?, 'agent_session', ?, ?, ?, ?)`,
  );
  const usage = db.prepare(
    `INSERT INTO session_usage (harness, session_id, source_file, day, model, source, task_id, purpose, input, output,
       cache_read, cache_write_5m, reported_cost_usd, updated_at, machine_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const review = db.prepare(
    `INSERT INTO task_reviews (id, task_id, round, cycle, status, trigger, opened_by, created_at, updated_at)
     VALUES (?, ?, ?, 1, 'submitted', 'move', 'claude-code', ?, ?)`,
  );
  const finding = db.prepare(
    `INSERT INTO review_findings (id, review_id, task_id, position, severity, title, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'A made-up finding', 'fixed', ?)`,
  );
  const notice = db.prepare(
    "INSERT INTO notifications (id, kind, task_id, title, body, dedupe_key, created_at) VALUES (?, ?, ?, '', '', ?, ?)",
  );
  const startOf: number[] = [];
  tasks.forEach((task, i) => {
    const created = now - DAY - ((i * 37 * DAY + i * 5 * HOUR) % (YEAR - DAY));
    const spent = Math.min(((i % 6) + 1) * 12 * HOUR, now - created - HOUR);
    const [started, reviewed, done] = [created + spent / 4, created + spent / 2, created + spent];
    startOf.push(started);
    setCreated.run(at(created), task.id);
    setWork.run(started / 1000, (done - started) / 1000, task.id);
    setTask.run(at(created), at(done), at(done), ["light", "standard", "deep", null][i % 4]!, task.id);
    if (task.kind === "epic") return;
    const stops =
      task.status === "backlog" ? [] : task.status === "planned" ? ["planned"] : ["planned", "in_progress", "review"];
    if (task.status === "done") stops.push("done");
    let from = "backlog";
    for (const to of stops) {
      const when = { planned: created + spent / 8, in_progress: started, review: reviewed, done }[to]!;
      event.run(task.id, at(when), "status_changed", JSON.stringify({ from, to }));
      from = to;
    }
    if (task.status !== "done" && task.status !== "review") return;
    setLinks.run(at(reviewed), task.id);
    if (task.status === "done") setPr.run(JSON.stringify({ merged: at(done) }), task.id);
    // A session that planned it, one that built it and two that went on, each over a few days, files and models.
    for (let n = 0; n < 4; n++) {
      const sessionId = id(1, i * 10 + n);
      const label = n === 0 ? "Planning it" : n === 1 ? "Implementing it" : null;
      const ref = { harness: n === 3 ? "codex" : "claude-code", sessionId, cwd: "/work" };
      const linked = n === 0 ? created : n === 1 ? started : reviewed;
      link.run(id(2, i * 10 + n), task.id, `session:${sessionId}`, label, JSON.stringify(ref), at(linked));
      for (let f = 0; f < 6; f++) {
        const when = linked + (f % 3) * DAY;
        const model = n === 3 ? "gpt-5.2-codex" : MODELS[(i + f) % 3]!;
        const file = `agent-${f}.jsonl`;
        const machine = machines[i % machines.length]!;
        const tokens = [9_000 + i, 30_000 + f * 700, 700_000 + i * 90, 40_000];
        usage.run(ref.harness, sessionId, file, day(when), model, "transcript", null, null, ...tokens, null, at(when), machine); // prettier-ignore
      }
    }
    const own = [2_000, 6_000, 90_000, 9_000, 0.35];
    usage.run("claude-code", `run-${i}`, "", day(reviewed), MODELS[0]!, "run_output", task.id, "review", ...own, at(reviewed), null); // prettier-ignore
    for (let round = 1; round <= 1 + (i % 3); round++) {
      const reviewId = id(3, i * 10 + round);
      const when = at(reviewed + round * 10 * MINUTE);
      review.run(reviewId, task.id, round, when, when);
      for (let p = 1; p <= 4; p++) {
        const severity = ["blocking", "major", "minor", "nit"][(i + p) % 4]!;
        finding.run(id(4, (i * 10 + round) * 10 + p), reviewId, task.id, p, severity, when);
      }
    }
    for (const [n, kind] of ["thread_waiting", "task_quiet"].entries())
      notice.run(id(5, i * 10 + n), kind, task.id, `seed:${i}:${n}`, at(reviewed));
    for (const to of ["blocked", "skipped"]) event.run(task.id, at(started), "step_updated", JSON.stringify({ to }));
  });

  // Runs go with their task's days; the ones without a task are spread over the year.
  const indexOf = new Map(tasks.map((t, i) => [t.id, i]));
  const setRun = db.prepare(
    "UPDATE sail_runs SET created_at = ?, started_at = ?, finished_at = ?, updated_at = ?, model_json = ? WHERE rowid = ?",
  );
  const runs = db.prepare("SELECT rowid AS row, task_id AS taskId FROM sail_runs ORDER BY rowid").all() as {
    row: number;
    taskId: string | null;
  }[];
  runs.forEach((run, i) => {
    const base = run.taskId ? startOf[indexOf.get(run.taskId)!]! : now - DAY - ((i * 53 * HOUR) % (YEAR - DAY));
    const start = Math.min(base + (i % 40) * 20 * MINUTE, now - HOUR);
    const model = JSON.stringify({ provider: "claude-code", model: MODELS[i % 3], effort: null, source: "tier" });
    setRun.run(at(start), at(start), at(start + 5 * MINUTE), at(start + 5 * MINUTE), model, run.row);
  });

  const commit = db.prepare(
    `INSERT INTO machine_commits (project_id, hash, patch_id, authored_at, machine_id, task_id, branch, subject)
     VALUES (?, ?, ?, ?, ?, ?, 'main', 'A made-up commit')`,
  );
  for (let i = 0; i < size.commits; i++) {
    const task = tasks[i % tasks.length]!;
    // Every tenth is a rebase of the one before it in the project: the same patch.
    const patch = i % 10 === 9 ? i - tasks.length : i;
    const when = at(now - DAY - ((i * 17 * HOUR) % (YEAR - DAY)));
    commit.run(task.projectId, `c${i}`, `p${patch}`, when, machines[i % machines.length]!, task.id);
  }
}
