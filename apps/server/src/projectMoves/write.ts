import { CUSTOM_AUTOMATION_PREFIX, taskNumberValue } from "@repo/contracts";
import { generateNKeysBetween } from "fractional-indexing";
import type { SQLInputValue } from "node:sqlite";
import type { Db } from "../db/database.ts";
import { AppError } from "../errors.ts";
import type { CrossLink, MovedTable, MovingRows, Row } from "./collect.ts";
import { MOVED_TABLES } from "./collect.ts";
import { movedFromOf, type MovePlan } from "./plan.ts";

// The two writes of a move (ADRs 0040, 0059), each one transaction the caller opens: the project, or the single tasks, onto
// the other board with its record of the move, then off the board they leave with the pointers. Rows go in as the
// database has them, with only what the other board needs changed.

export interface MoveSides {
  moveId: string;
  at: string;
  actor: string;
  from: { id: string; name: string };
  to: { id: string; name: string };
}

const all = (db: Db, sql: string, ...params: SQLInputValue[]) => db.prepare(sql).all(...params) as Row[];
const IN = "IN (SELECT value FROM json_each(?))";

/** Inserts rows, checking their keys against the table's columns (they go into the SQL). `ignore`: skip a row there already. */
function insert(db: Db, table: string, rows: readonly Row[], { ignore = false } = {}): number {
  if (rows.length === 0) return 0;
  const columns = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
  );
  let added = 0;
  for (const row of rows) {
    const keys = Object.keys(row);
    const unknown = keys.find((k) => !columns.has(k));
    if (unknown) throw new AppError("INTERNAL", `The other board has no column ${table}.${unknown}`);
    const sql = `INSERT ${ignore ? "OR IGNORE " : ""}INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`;
    added += Number(db.prepare(sql).run(...Object.values(row)).changes);
  }
  return added;
}

const log = (db: Db, taskId: string, at: string, actor: string, type: string, payload: Record<string, unknown>) =>
  db
    .prepare("INSERT INTO logbook_entries (task_id, at, actor, type, payload_json) VALUES (?, ?, ?, ?, ?)")
    .run(taskId, at, actor, type, JSON.stringify(payload));

const isWorking = (mode: unknown) => mode === "on" || mode === "preview";
const isCustom = (automation: unknown) => String(automation).startsWith(CUSTOM_AUTOMATION_PREFIX);

/** A switch as it arrives: a custom automation's in Preview, any other off, so nothing acts there by itself. */
function arriving(row: Row): Row {
  if (!isWorking(row.mode)) return row;
  const mode = isCustom(row.automation) ? "preview" : "off";
  if (mode === row.mode) return row;
  return { ...row, mode, last_on_mode: row.mode ?? null };
}

/** How many of the project's own switches the move turns off or to Preview. */
export const switchesTurned = (rows: MovingRows, into: string | null): number =>
  rows.rows.sail_settings.filter(
    (s) => !(into !== null && s.scope_kind === "project") && isWorking(s.mode) && arriving(s).mode !== s.mode,
  ).length;

const crossPayload = (link: CrossLink, numberOf: (id: string) => Row | undefined, sides: { board: string }) => {
  const other = numberOf(link.otherId);
  return {
    kind: link.kind,
    task: other ? taskNumberValue({ number: Number(other.number), numberPrefix: String(other.number_prefix) }) : null,
    title: other ? String(other.title) : null,
    board: sides.board,
  };
};

/**
 * Where each task that goes into a project already there goes in its column: at the end, in the order they had, as a task
 * put into another project does. Their old places say nothing among that project's cards, and one may be taken.
 */
function placesAtEnd(db: Db, rows: MovingRows, plan: MovePlan): Map<string, string> {
  const columns = new Map<string, Row[]>();
  for (const task of rows.rows.tasks) {
    const key = JSON.stringify([plan.targets.get(String(task.project_id)), task.status]);
    columns.set(key, [...(columns.get(key) ?? []), task]);
  }
  const places = new Map<string, string>();
  for (const [key, tasks] of columns) {
    const [projectId, status] = JSON.parse(key) as [string, string];
    const last = all(
      db,
      `SELECT position FROM tasks WHERE project_id = ? AND status = ? AND archived_at IS NULL AND deleted_at IS NULL
       ORDER BY position DESC LIMIT 1`,
      projectId,
      status,
    )[0];
    const inOrder = tasks.toSorted((a, b) => (String(a.position) < String(b.position) ? -1 : 1));
    const keys = generateNKeysBetween(last ? String(last.position) : null, null, inOrder.length);
    for (const [i, task] of inOrder.entries()) places.set(String(task.id), keys[i]!);
  }
  return places;
}

/**
 * Writes the project, or the tasks, onto the other board and its record of the move. Inside a transaction of `db` with
 * foreign keys deferred: it throws, rolling back, when a reference is broken or a row didn't go in.
 */
export function loadInto(
  db: Db,
  rows: MovingRows,
  plan: MovePlan,
  sides: MoveSides,
  { flagsOff, numberOf }: { flagsOff: ReadonlySet<string>; numberOf: (id: string) => Row | undefined },
): void {
  db.exec("PRAGMA defer_foreign_keys = ON");
  const { at } = sides;
  // Whether the project comes with its tasks; else they go into one that is there.
  const ownProject = rows.whole && plan.into === null;
  const taskIds = rows.taskIds;
  const projectOf = new Map(rows.rows.tasks.map((t) => [String(t.id), plan.targets.get(String(t.project_id))]));
  if ([...projectOf.values()].some((id) => id === undefined)) {
    throw new AppError("INTERNAL", `Some tasks have no project to go into on "${sides.to.name}"`);
  }
  const places = ownProject ? null : placesAtEnd(db, rows, plan);
  const fleet = new Set(all(db, "SELECT id FROM fleet").map((r) => String(r.id)));
  const inTasks = (id: unknown) => (typeof id === "string" && taskIds.has(id) ? id : null);
  // A task's row goes where the task goes: a run of it may name a project the task was in before.
  const toProject = (row: Row): Row => {
    if (!("project_id" in row) || row.project_id === null) return row;
    const project =
      (typeof row.task_id === "string" ? projectOf.get(row.task_id) : undefined) ??
      plan.targets.get(String(row.project_id)) ??
      plan.into;
    return { ...row, project_id: project };
  };

  const shaped: Record<MovedTable, Row[]> = {
    ...rows.rows,
    projects: ownProject ? rows.rows.projects : [],
    tasks: rows.rows.tasks.map((task) => {
      const choice = plan.numbers.get(String(task.id))!;
      return {
        ...task,
        project_id: projectOf.get(String(task.id))!,
        position: places?.get(String(task.id)) ?? task.position!,
        target_branch: plan.branchesCleared.has(String(task.id)) ? null : (task.target_branch ?? null),
        run_on: plan.machinesCleared.has(String(task.id)) ? null : (task.run_on ?? null),
        number: choice.number,
        number_prefix: choice.prefix,
        moved_from_json: choice.movedFrom ? JSON.stringify(choice.movedFrom) : null,
        resolved_by_task_id: inTasks(task.resolved_by_task_id),
        parent_id: inTasks(task.parent_id),
        ran_on_machine_id:
          typeof task.ran_on_machine_id === "string" && fleet.has(task.ran_on_machine_id)
            ? task.ran_on_machine_id
            : null,
        sail: flagsOff.has(String(task.id)) ? 0 : (task.sail ?? null),
        // What the owner approved was for the project it was in (services/approvals.ts): another one needs a yes again.
        approval_json: ownProject ? (task.approval_json ?? null) : null,
      };
    }),
    logbook_entries: rows.rows.logbook_entries.map(({ id: _id, ...entry }) => entry),
    task_session_requests: rows.rows.task_session_requests.map(toProject),
    sail_recurring: rows.rows.sail_recurring.map((rule) => ({
      ...toProject(rule),
      enabled: 0,
      last_task_id: inTasks(rule.last_task_id),
    })),
    // The project's switches go with it unless its tasks go into another project, whose own win.
    sail_settings: rows.rows.sail_settings.filter((s) => ownProject || s.scope_kind !== "project").map(arriving),
    sail_runs: rows.rows.sail_runs.map(toProject),
    sail_auto_pauses: ownProject ? rows.rows.sail_auto_pauses : [],
    sail_machines: ownProject ? rows.rows.sail_machines : [],
    sail_work: ownProject ? rows.rows.sail_work.filter((w) => fleet.has(String(w.machine_id))) : [],
    repo_pr_reviews: rows.rows.repo_pr_reviews.map((r) => ({ ...toProject(r), task_id: inTasks(r.task_id) })),
    lost_holds: rows.rows.lost_holds.filter((h) => fleet.has(String(h.machine_id))),
  };
  insert(db, "label_colors", plan.labelColors, { ignore: true });
  // Rows a board keeps once whatever brings them (a dedupe key, a pull request, a session read twice): the other board
  // already has them, from its own run or read, and the move adds nothing to its count.
  const once = new Set<MovedTable>([
    "notifications",
    "sail_runs",
    "repo_pr_reviews",
    "session_usage",
    "session_usage_cursor",
    "session_usage_thread",
  ]);
  for (const table of MOVED_TABLES) {
    if (table !== "task_fences" && table !== "start_grants")
      insert(db, table, shaped[table], { ignore: once.has(table) });
  }
  // A machine's start grant for a task (ADR 0048): one this board kept from before the project last left it is older
  // than one given where it went, so the newer of the two stays, or a move back would end the wait for that machine
  // early. Either way it is carried: the machine asked it of the other board's store, so nothing this board hears from
  // its store ends it early; it holds until it runs out.
  const grants = db.prepare(
    `INSERT INTO start_grants (task_id, machine_id, machine_name, fence, granted_at, carried) VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT (task_id, machine_id) DO UPDATE SET carried = 1,
       machine_name = CASE WHEN excluded.granted_at > start_grants.granted_at
         THEN excluded.machine_name ELSE start_grants.machine_name END,
       fence = CASE WHEN excluded.granted_at > start_grants.granted_at THEN excluded.fence ELSE start_grants.fence END,
       granted_at = max(start_grants.granted_at, excluded.granted_at)`,
  );
  for (const g of shaped.start_grants) {
    grants.run(String(g.task_id), String(g.machine_id), String(g.machine_name), Number(g.fence), String(g.granted_at));
  }
  // A task's fence counts only ever rise (fleet.md#the-dispatch-fence): one that was here before keeps the higher of
  // each, so neither board sends a machine a count it was already told to refuse.
  const fences = db.prepare(
    `INSERT INTO task_fences (task_id, seq, stopped_seq) VALUES (?, ?, ?)
     ON CONFLICT (task_id) DO UPDATE SET seq = max(seq, excluded.seq), stopped_seq = max(stopped_seq, excluded.stopped_seq)`,
  );
  for (const f of shaped.task_fences) fences.run(String(f.task_id), Number(f.seq), Number(f.stopped_seq));
  // The map of folders stays with each board, but a folder project's key is its machine's row of it, as migration 097
  // and a restore give it: without one its folder would show as unknown here while that machine is away.
  if (ownProject) {
    db.prepare(
      `INSERT INTO project_folders (project_id, machine_id, path, remote, state, seen_at)
       SELECT p.id, p.machine_id, p.machine_folder, p.machine_folder_remote, 'ready', NULL
       FROM projects p JOIN fleet f ON f.id = p.machine_id
       WHERE p.id = ? AND p.machine_folder IS NOT NULL
       ON CONFLICT (project_id, machine_id) DO NOTHING`,
    ).run(String(rows.projects[0]!.id));
  }

  const kept = [...plan.numbers.values()];
  db.prepare("UPDATE counters SET value = max(value, ?) WHERE name = 'task_number'").run(plan.counter);
  for (const [prefix, number] of plan.machineCounters) {
    db.prepare(
      `INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = max(value, excluded.value)`,
    ).run(`machine_task_number:${prefix}`, number);
  }
  // Home again: the number its pointer kept is its own.
  db.prepare(`DELETE FROM moved_tasks WHERE task_id ${IN}`).run(JSON.stringify([...taskIds]));
  recordMove(db, "in", rows, plan, { ...sides, other: sides.from });

  const titles = new Map(
    all(db, `SELECT id, title FROM projects WHERE id ${IN}`, JSON.stringify([...plan.targets.values()])).map((p) => [
      String(p.id),
      String(p.title),
    ]),
  );
  for (const task of rows.rows.tasks) {
    const id = String(task.id);
    const choice = plan.numbers.get(id)!;
    const renumbered = choice.prefix !== String(task.number_prefix) || choice.number !== Number(task.number);
    log(db, id, at, sides.actor, "project_moved", {
      from: sides.from.name,
      to: sides.to.name,
      ...(renumbered
        ? {
            fromNumber: taskNumberValue({ number: Number(task.number), numberPrefix: String(task.number_prefix) }),
            // Home again, to the number it had here.
            ...(choice.back ? { back: true } : {}),
          }
        : {}),
      ...(ownProject ? {} : { into: titles.get(projectOf.get(id)!) ?? "" }),
      ...(rows.whole ? {} : { alone: true, ...(task.sail === 1 ? { sailOff: true } : {}) }),
      ...(plan.machinesCleared.has(id) ? { machineCleared: true } : {}),
    });
    if (plan.branchesCleared.has(id)) {
      log(db, id, at, sides.actor, "target_changed", { from: task.target_branch, to: null });
    }
  }
  // Its own flag is off for the move itself when it came alone, which its entry above says.
  const blockerGone = (id: string) => rows.whole && flagsOff.has(id);
  for (const link of rows.crossLinks) {
    log(db, link.taskId, at, sides.actor, "link_dropped", {
      ...crossPayload(link, numberOf, { board: sides.from.name }),
      ...(blockerGone(link.taskId) ? { sailOff: true } : {}),
    });
  }

  const broken = db.prepare("PRAGMA foreign_key_check").all();
  if (broken.length > 0) {
    throw new AppError(
      "INTERNAL",
      `The move would leave ${broken.length} broken reference(s) on "${sides.to.name}"`,
      broken.slice(0, 10),
    );
  }
  const arrived = db
    .prepare(`SELECT count(*) AS n FROM tasks WHERE project_id ${IN} AND id ${IN}`)
    .get(JSON.stringify([...plan.targets.values()]), JSON.stringify([...taskIds])) as { n: number };
  if (arrived.n !== taskIds.size || kept.length !== taskIds.size) {
    throw new AppError("INTERNAL", `Only ${arrived.n} of ${taskIds.size} tasks arrived on "${sides.to.name}"`);
  }
}

/** A board's own record of a move, in the transaction that made it: what a start after a crash goes by. */
function recordMove(
  db: Db,
  side: "in" | "out",
  rows: MovingRows,
  { into }: Pick<MovePlan, "into">,
  { moveId, at, other }: Pick<MoveSides, "moveId" | "at"> & { other: { id: string; name: string } },
): void {
  db.prepare(
    `INSERT INTO project_moves (id, side, project_id, into_project_id, project_title, other_board_id, other_board_name, tasks, at, task_ids_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    moveId,
    side,
    // None for a stopped move of tasks that are gone from here by the time it is finished.
    String(rows.projects[0]?.id ?? ""),
    into,
    rows.title,
    other.id,
    other.name,
    rows.taskIds.size,
    at,
    rows.whole ? null : JSON.stringify([...rows.taskIds]),
  );
}

/** The other side of a link, as it is logged on the task that stays. */
const mirrored: Record<CrossLink["kind"], CrossLink["kind"] | "epic-task"> = {
  blocks: "blocked-by",
  "blocked-by": "blocks",
  "closed-by": "closes",
  closes: "closed-by",
  epic: "epic-task",
};

/**
 * Takes the project, or the tasks, off the board they leave, keeping a pointer for each task and its record of the move.
 * A project whose tasks moved alone stays, with all that is its own. Inside a transaction of `db`; the database's own
 * cascades remove what hangs off the project and its tasks.
 */
export function removeFrom(
  db: Db,
  rows: MovingRows,
  plan: Pick<MovePlan, "into" | "numbers">,
  sides: MoveSides,
  { flagsOff }: { flagsOff: ReadonlySet<string> },
): void {
  const { at, moveId } = sides;
  const ids = JSON.stringify([...rows.taskIds]);
  const byId = new Map(rows.rows.tasks.map((t) => [String(t.id), t]));

  for (const link of rows.crossLinks) {
    const task = byId.get(link.taskId)!;
    // A task purged where it went, before a stopped move was finished, is named by the number it had here.
    const choice = plan.numbers.get(link.taskId) ?? { number: Number(task.number), prefix: String(task.number_prefix) };
    log(db, link.otherId, at, sides.actor, "link_dropped", {
      kind: mirrored[link.kind],
      task: taskNumberValue({ number: choice.number, numberPrefix: choice.prefix }),
      title: String(task.title),
      board: sides.to.name,
      ...(flagsOff.has(link.otherId) ? { sailOff: true } : {}),
    });
  }
  const staying = [...flagsOff].filter((id) => !rows.taskIds.has(id));
  db.prepare(`UPDATE tasks SET sail = 0 WHERE id ${IN}`).run(JSON.stringify(staying));
  db.prepare(`UPDATE tasks SET resolved_by_task_id = NULL WHERE resolved_by_task_id ${IN} AND id NOT ${IN}`).run(
    ids,
    ids,
  );

  const pointer = db.prepare(
    `INSERT INTO moved_tasks (task_id, number, number_prefix, title, move_id, to_board_id, to_board_name, to_number, to_number_prefix, moved_at, alone, alias_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const task of rows.rows.tasks) {
    const choice = plan.numbers.get(String(task.id));
    db.prepare("DELETE FROM moved_tasks WHERE task_id = ? OR (number_prefix = ? AND number = ?)").run(
      String(task.id),
      String(task.number_prefix),
      Number(task.number),
    );
    // Purged where it went before a stopped move was finished: there is nothing left to point to.
    if (!choice) continue;
    pointer.run(
      String(task.id),
      Number(task.number),
      String(task.number_prefix),
      String(task.title),
      moveId,
      sides.to.id,
      sides.to.name,
      choice.number,
      choice.prefix,
      at,
      rows.whole ? 0 : 1,
      // The number a machine gave it before a migration into Cortex, which names it on this board only.
      movedFromOf(task.moved_from_json)?.sameBoard ? task.moved_from_json! : null,
    );
  }

  // What has no foreign key to the project or its tasks goes by hand; the rest follows them. Not the tasks' fence
  // counts: kept, they stay a floor here, should a task come back by a move or an older backup.
  const del = db.prepare("DELETE FROM sail_settings WHERE scope_kind = ? AND scope_id = ? AND automation = ?");
  for (const s of rows.rows.sail_settings)
    del.run(s.scope_kind as string, s.scope_id as string, s.automation as string);
  const usage = db.prepare(
    "DELETE FROM session_usage WHERE harness = ? AND session_id = ? AND source_file = ? AND day = ? AND model = ?",
  );
  for (const u of rows.rows.session_usage) {
    usage.run(u.harness as string, u.session_id as string, u.source_file as string, u.day as string, u.model as string);
  }
  const cursor = db.prepare(
    "DELETE FROM session_usage_cursor WHERE harness = ? AND session_id = ? AND source_file = ?",
  );
  for (const c of rows.rows.session_usage_cursor)
    cursor.run(c.harness as string, c.session_id as string, c.source_file as string);
  const thread = db.prepare("DELETE FROM session_usage_thread WHERE thread_id = ? AND harness = ? AND session_id = ?");
  for (const t of rows.rows.session_usage_thread)
    thread.run(t.thread_id as string, t.harness as string, t.session_id as string);
  const review = db.prepare("DELETE FROM repo_pr_reviews WHERE host = ? AND repo = ? AND number = ?");
  for (const r of rows.rows.repo_pr_reviews) review.run(r.host as string, r.repo as string, r.number as number);
  db.prepare(`DELETE FROM task_relations WHERE blocker_id ${IN} OR blocked_id ${IN}`).run(ids, ids);
  // Its tasks' start grants went with them: the board they went to answers for their machines now.
  db.prepare(`DELETE FROM start_grants WHERE task_id ${IN}`).run(ids);
  db.prepare(`DELETE FROM tasks WHERE id ${IN}`).run(ids);
  if (rows.whole) db.prepare("DELETE FROM projects WHERE id = ?").run(String(rows.projects[0]!.id));

  recordMove(db, "out", rows, plan, { ...sides, other: sides.to });
  const left = db.prepare(`SELECT count(*) AS n FROM tasks WHERE id ${IN}`).get(ids) as { n: number };
  if (left.n !== 0) throw new AppError("INTERNAL", `${left.n} of the tasks are still on "${sides.from.name}"`);
}
