import {
  type LostLink,
  type MovedFrom,
  type ProjectMovePreview,
  type ProjectMoveRefusal,
  type SameProjectWhy,
  type TaskMoveMatchWhy,
} from "@repo/contracts";
import type { SQLInputValue } from "node:sqlite";
import type { Db } from "../db/database.ts";
import { GENERAL_PROJECT_KEY } from "../services/projects.ts";
import { named, type MovingRows, type Row } from "./collect.ts";

// What a move does on the other board (ADRs 0040, 0059): which number each task gets there, which project its tasks go
// into, and what that board lacks. Reads both databases and writes neither, so the preview and the
// move itself, which plans again inside its transaction, get the same answer.

export interface NumberChoice {
  prefix: string;
  number: number;
  /** Set when the task's number was taken there: what it was where it came from. */
  movedFrom: MovedFrom | null;
  /** It was on that board before, and gets the number it had there. */
  back: boolean;
}

export interface MovePlan {
  existing: ProjectMovePreview["existing"];
  /** The project there the tasks go into: null for their own, which moves with them, and for tasks that go into several. */
  into: string | null;
  /** The project there each project's tasks go into, by the id of the one they are in now. */
  targets: ReadonlyMap<string, string>;
  /** Moving tasks whose branch is their old repository's, which the project they go into isn't of. */
  branchesCleared: ReadonlySet<string>;
  /** Moving tasks whose choice of a machine can't be kept in the project they go into. */
  machinesCleared: ReadonlySet<string>;
  numbers: Map<string, NumberChoice>;
  /** The board's number counter once the kept numbers are in, so a new task there doesn't take one. */
  counter: number;
  /** The highest number kept under each machine's prefix. */
  machineCounters: Map<string, number>;
  /** Tasks whose id the other board has already. */
  tasksThere: string[];
  labelColors: Row[];
}

const get = (db: Db, sql: string, ...params: SQLInputValue[]) => db.prepare(sql).get(...params) as Row | undefined;
const all = (db: Db, sql: string, ...params: SQLInputValue[]) => db.prepare(sql).all(...params) as Row[];
const IN = "IN (SELECT value FROM json_each(?))";

const numbered = (row: Row) => ({ number: Number(row.number), numberPrefix: String(row.number_prefix ?? "") });

/** The id of a board's General project as stored: it may have been deleted since. */
export function generalOf(db: Db): string | null {
  const row = get(db, "SELECT value_json FROM settings WHERE key = ?", GENERAL_PROJECT_KEY);
  try {
    return row ? (JSON.parse(String(row.value_json)) as string) : null;
  } catch {
    return null;
  }
}

/**
 * A project on the other board that is this one: the same id, or the same repository, as a board has
 * one project for each repository. A project keyed by a folder on a machine whose folder has gained a git remote since
 * (cortex.md#projects-by-machine-and-folder) is of that repository here.
 */
function sameProject(target: Db, project: Row): MovePlan["existing"] {
  const repository = project.repository ?? project.machine_folder_remote ?? null;
  const found = (row: Row | undefined, why: SameProjectWhy, required: boolean): MovePlan["existing"] =>
    row ? { id: String(row.id), title: String(row.title), why, required } : null;
  return (
    found(get(target, "SELECT id, title FROM projects WHERE id = ?", project.id as string), "id", true) ??
    (repository
      ? found(
          get(
            target,
            "SELECT id, title FROM projects WHERE repository = ? ORDER BY archived_at IS NOT NULL, created_at",
            repository,
          ),
          "repository",
          true,
        )
      : null)
  );
}

/** The project there a project's tasks go into, and the one they would without a choice. */
export interface TaskTarget {
  project: Row;
  match: { id: string; title: string; why: TaskMoveMatchWhy } | null;
  into: { id: string; title: string } | null;
}

/**
 * Where single tasks go on the other board, for each project they are in: the project there the owner chose, else the one
 * that is the same (General for General), when it is in use. `into` is null for one that has neither.
 */
export function taskTargets(
  source: Db,
  target: Db,
  rows: MovingRows,
  chosen: Readonly<Record<string, string>>,
): TaskTarget[] {
  const open = (id: string | null) => {
    const row =
      id === null ? undefined : get(target, "SELECT id, title FROM projects WHERE id = ? AND archived_at IS NULL", id);
    return row ? { id: String(row.id), title: String(row.title) } : null;
  };
  const general = generalOf(source);
  return rows.projects.map((project) => {
    const same = String(project.id) === general ? null : sameProject(target, project);
    const why: TaskMoveMatchWhy = same?.why ?? "general";
    const found = open(String(project.id) === general ? generalOf(target) : (same?.id ?? null));
    const choice = chosen[String(project.id)];
    return {
      project,
      match: found ? { ...found, why } : null,
      into: choice === undefined ? found : open(choice),
    };
  });
}

/** The projects of a board tasks can go into, in the board's order. */
export const openProjects = (db: Db): Array<{ id: string; title: string }> =>
  all(db, "SELECT id, title FROM projects WHERE archived_at IS NULL ORDER BY position, id").map((p) => ({
    id: String(p.id),
    title: String(p.title),
  }));

/** Which number each task gets there: its own where it is free, the one it had there before, or the board's next. */
function numbersFor(
  source: Db,
  target: Db,
  rows: MovingRows,
  fromBoard: string,
  at: string,
): Pick<MovePlan, "numbers" | "counter" | "machineCounters"> {
  const tasks = rows.rows.tasks;
  const ids = JSON.stringify(tasks.map((t) => String(t.id)));
  // A pointer this board kept when the task left it before: its number here is its own again.
  const back = new Map(
    all(target, `SELECT task_id, number, number_prefix, alias_json FROM moved_tasks WHERE task_id ${IN}`, ids).map(
      (p) => [
        String(p.task_id),
        { prefix: String(p.number_prefix), number: Number(p.number), alias: movedFromOf(p.alias_json) },
      ],
    ),
  );
  const taken = new Set(
    [
      ...all(target, "SELECT number_prefix, number FROM tasks"),
      ...all(target, `SELECT number_prefix, number FROM moved_tasks WHERE task_id NOT ${IN}`, ids),
    ].map((r) => `${String(r.number_prefix)}#${Number(r.number)}`),
  );
  // A machine's prefix means that machine on both boards, or nobody there: otherwise its number would name another's.
  const prefixHere = new Map(all(source, "SELECT prefix, id FROM fleet").map((r) => [String(r.prefix), String(r.id)]));
  const prefixThere = new Map(all(target, "SELECT prefix, id FROM fleet").map((r) => [String(r.prefix), String(r.id)]));
  const samePrefix = (prefix: string) => !prefixThere.has(prefix) || prefixThere.get(prefix) === prefixHere.get(prefix);

  // Every number up to a counter was handed out there once, though its task may since have been purged: a #N in a commit
  // or a note there names that task, so only a number past the counter is free.
  const handedOut = new Map(
    all(target, "SELECT name, value FROM counters WHERE name = 'task_number' OR name LIKE 'machine_task_number:%'").map(
      (r) => [String(r.name).replace(/^machine_task_number:|^task_number$/, ""), Number(r.value)],
    ),
  );
  const free = (prefix: string, number: number) =>
    !taken.has(`${prefix}#${number}`) && number > (handedOut.get(prefix) ?? 0);

  const numbers = new Map<string, NumberChoice>();
  const machineCounters = new Map<string, number>();
  const keep = (id: string, prefix: string, number: number, movedFrom: MovedFrom | null, returns = false) => {
    numbers.set(id, { prefix, number, movedFrom, back: returns });
    taken.add(`${prefix}#${number}`);
    if (prefix) machineCounters.set(prefix, Math.max(machineCounters.get(prefix) ?? 0, number));
  };
  const later: Row[] = [];
  for (const task of tasks) {
    const id = String(task.id);
    const { number, numberPrefix: prefix } = numbered(task);
    const before = back.get(id);
    if (before && !taken.has(`${before.prefix}#${before.number}`)) {
      const same = before.prefix === prefix && before.number === number;
      // Back where it was renumbered from: it says nothing of the board between.
      keep(id, before.prefix, before.number, before.alias ?? (same ? cameFrom(task) : null), true);
    } else if (free(prefix, number) && (prefix === "" || samePrefix(prefix))) {
      keep(id, prefix, number, cameFrom(task));
    } else {
      later.push(task);
    }
  }
  const counterRow = get(target, "SELECT value FROM counters WHERE name = 'task_number'");
  const kept = [...numbers.values()].filter((n) => n.prefix === "").map((n) => n.number);
  let counter = Math.max(Number(counterRow?.value ?? 0), ...kept);
  for (const task of later) {
    do counter += 1;
    while (taken.has(`#${counter}`));
    keep(String(task.id), "", counter, {
      board: fromBoard,
      ...numbered(task),
      at,
      ...(rows.whole ? {} : { alone: true }),
    });
  }
  return { numbers, counter, machineCounters };
}

/** What a task already said of where it was renumbered from, kept while its number stays. */
function cameFrom(task: Row): MovedFrom | null {
  const from = movedFromOf(task.moved_from_json);
  // A number a machine gave it on the board it leaves names it there only: that board's pointer keeps it.
  return from?.sameBoard ? null : from;
}

/** A `moved_from_json`, read. */
export function movedFromOf(json: Row[string] | undefined): MovedFrom | null {
  if (typeof json !== "string") return null;
  try {
    return JSON.parse(json) as MovedFrom;
  } catch {
    return null;
  }
}

export interface PlanOptions {
  /** For a whole project: the project there the owner chose to put its tasks in, null for its own. */
  into?: string | null;
  /** For single tasks: the project there each project's tasks go into (`taskTargets`), as far as chosen. */
  targets?: ReadonlyMap<string, string>;
  /** Whether a task set to `runOn` may stay so in the project `projectId` there. */
  mayRunOn?: (projectId: string, runOn: string) => boolean;
  fromBoard: string;
  at: string;
}

/** Plans the move of `rows` from `source` onto `target`. */
export function planMove(
  source: Db,
  target: Db,
  rows: MovingRows,
  { into = null, targets, mayRunOn = () => true, fromBoard, at }: PlanOptions,
): MovePlan {
  const ids = JSON.stringify([...rows.taskIds]);
  const missing = (table: string, key: string, list: readonly Row[]) => {
    const there = new Set(
      all(target, `SELECT ${key} FROM ${table} WHERE ${key} ${IN}`, JSON.stringify(list.map((r) => r[key]))).map(
        (r) => r[key],
      ),
    );
    return list.filter((r) => !there.has(r[key]));
  };
  const [project] = rows.projects;
  const goesTo = rows.whole
    ? new Map([[String(project!.id), into ?? String(project!.id)]])
    : (targets ?? new Map<string, string>());
  const distinct = [...new Set(goesTo.values())];
  const branchesCleared = new Set<string>();
  const machinesCleared = new Set<string>();
  if (!rows.whole) {
    const repositoryOf = (db: Db, id: string) =>
      get(db, "SELECT repository FROM projects WHERE id = ?", id)?.repository ?? null;
    const sameRepository = new Map(
      [...goesTo].map(([from, to]) => {
        const here = repositoryOf(source, from);
        return [from, here !== null && here === repositoryOf(target, to)];
      }),
    );
    for (const task of rows.rows.tasks) {
      const from = String(task.project_id);
      const to = goesTo.get(from);
      if (to === undefined) continue;
      if (task.target_branch !== null && !sameRepository.get(from)) branchesCleared.add(String(task.id));
      if (typeof task.run_on === "string" && !mayRunOn(to, task.run_on)) machinesCleared.add(String(task.id));
    }
  }
  return {
    existing: rows.whole ? sameProject(target, project!) : null,
    into: rows.whole ? into : distinct.length === 1 ? distinct[0]! : null,
    targets: goesTo,
    branchesCleared,
    machinesCleared,
    ...numbersFor(source, target, rows, fromBoard, at),
    tasksThere: all(target, `SELECT number, number_prefix, title FROM tasks WHERE id ${IN} ORDER BY number`, ids).map(
      named,
    ),
    labelColors: missing("label_colors", "label", rows.labelColors),
  };
}

/** The links the move drops, as the preview lists them. */
export function lostLinks(source: Db, rows: MovingRows): LostLink[] {
  const byId = new Map(rows.rows.tasks.map((t) => [String(t.id), t]));
  const others = new Map(
    all(
      source,
      `SELECT t.id, t.number, t.number_prefix, t.title, p.title AS project FROM tasks t JOIN projects p ON p.id = t.project_id
       WHERE t.id ${IN}`,
      JSON.stringify(rows.crossLinks.map((l) => l.otherId)),
    ).map((t) => [String(t.id), t]),
  );
  return rows.crossLinks.flatMap((link) => {
    const task = byId.get(link.taskId);
    const other = others.get(link.otherId);
    return task && other
      ? [{ kind: link.kind, task: named(task), other: named(other), otherProject: String(other.project) }]
      : [];
  });
}

/**
 * Tasks that lose a blocker that isn't done, on either board, and are flagged for Sail: their flag goes off, so they
 * don't start before what they waited for.
 */
export function flagsOff(source: Db, rows: MovingRows): Array<{ id: string; label: string }> {
  const ids = rows.crossLinks.flatMap((l) =>
    l.kind === "blocks"
      ? [{ blocked: l.otherId, blocker: l.taskId }]
      : l.kind === "blocked-by"
        ? [{ blocked: l.taskId, blocker: l.otherId }]
        : [],
  );
  if (ids.length === 0) return [];
  const tasks = new Map(
    all(
      source,
      `SELECT id, number, number_prefix, title, status, sail FROM tasks WHERE id ${IN}`,
      JSON.stringify(ids.flatMap((p) => [p.blocked, p.blocker])),
    ).map((t) => [String(t.id), t]),
  );
  const seen = new Set<string>();
  return ids.flatMap(({ blocked, blocker }) => {
    const task = tasks.get(blocked);
    if (!task || task.sail !== 1 || tasks.get(blocker)?.status === "done" || seen.has(blocked)) return [];
    seen.add(blocked);
    return [{ id: blocked, label: named(task) }];
  });
}

/** The moving tasks flagged for Sail, whose flag goes off when they move without their project (ADR 0059). */
export const flaggedTasks = (rows: MovingRows): Row[] => rows.rows.tasks.filter((t) => t.sail === 1);

/** Why the plan can't be carried out: tasks that are there already, or a project there that it would clash with. */
export function planRefusals(
  plan: MovePlan,
  toName: string,
  { whole }: Pick<MovingRows, "whole">,
): ProjectMoveRefusal[] {
  const refusals: ProjectMoveRefusal[] = [];
  if (plan.tasksThere.length > 0) {
    refusals.push({
      kind: "tasks-there",
      message: `Some of ${whole ? "its" : "these"} tasks are on "${toName}" already, as a backup put them there. Delete them there for good first.`,
      items: plan.tasksThere,
    });
  }
  if (!whole) return refusals;
  const { existing, into } = plan;
  if (into !== null && into !== existing?.id) {
    refusals.push({
      kind: "into",
      message: `The tasks can only be put into the project on "${toName}" that is this one.`,
      items: [],
    });
  } else if (existing?.required && into === null) {
    const why = {
      id: "is this project",
      repository: "has the same repository, and a board has one project for each",
    }[existing.why];
    refusals.push({
      kind: "into",
      message: `"${existing.title}" on "${toName}" ${why}, so the tasks can only go into it.`,
      items: [],
    });
  }
  return refusals;
}
