import {
  taskLabel,
  type LostLink,
  type MovedFrom,
  type ProjectMovePreview,
  type ProjectMoveRefusal,
  type SameProjectWhy,
} from "@repo/contracts";
import type { SQLInputValue } from "node:sqlite";
import type { Db } from "../db/database.ts";
import type { ProjectRows, Row } from "./collect.ts";

// What a move of a project does on the other board (ADR 0040): which number each task gets there, whether a project of
// its own is already there, and what that board lacks. Reads both databases and writes neither, so the preview and the
// move itself, which plans again inside its transaction, get the same answer.

export interface NumberChoice {
  prefix: string;
  number: number;
  /** Set when the task's number was taken there: what it was where it came from. */
  movedFrom: MovedFrom | null;
}

export interface MovePlan {
  existing: ProjectMovePreview["existing"];
  /** The project there the tasks go into: null for their own, which moves with them. */
  into: string | null;
  numbers: Map<string, NumberChoice>;
  /** The board's number counter once the kept numbers are in, so a new task there doesn't take one. */
  counter: number;
  /** The highest number kept under each machine's prefix. */
  machineCounters: Map<string, number>;
  /** Tasks whose id the other board has already. */
  tasksThere: string[];
  labelColors: Row[];
  templates: Row[];
  automations: Row[];
  /** Skills those automations brought, that the other board has none of that name. */
  skills: Row[];
  fallbacks: string[];
}

const get = (db: Db, sql: string, ...params: SQLInputValue[]) => db.prepare(sql).get(...params) as Row | undefined;
const all = (db: Db, sql: string, ...params: SQLInputValue[]) => db.prepare(sql).all(...params) as Row[];
const IN = "IN (SELECT value FROM json_each(?))";

const numbered = (row: Row) => ({ number: Number(row.number), numberPrefix: String(row.number_prefix ?? "") });
/** `#12 Title`. */
export const named = (row: Row): string => `${taskLabel(numbered(row))} ${String(row.title)}`;

/**
 * A project on the other board that is this one: the same id, the same folder, or the same repository, as a board has
 * one project for each repository. A project keyed by a folder on a machine whose folder has gained a git remote since
 * (cortex.md#projects-by-machine-and-folder) is of that repository here.
 */
function sameProject(target: Db, project: Row): MovePlan["existing"] {
  const repository = project.repository ?? project.machine_folder_remote ?? null;
  const found = (row: Row | undefined, why: SameProjectWhy, required: boolean): MovePlan["existing"] =>
    row ? { id: String(row.id), title: String(row.title), why, required } : null;
  return (
    found(get(target, "SELECT id, title FROM projects WHERE id = ?", project.id as string), "id", true) ??
    (project.workspace_key
      ? found(
          get(target, "SELECT id, title FROM projects WHERE workspace_key = ?", project.workspace_key),
          "folder",
          true,
        )
      : null) ??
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

/** Which number each task gets there: its own where it is free, the one it had there before, or the board's next. */
function numbersFor(
  source: Db,
  target: Db,
  rows: ProjectRows,
  fromBoard: string,
  at: string,
): Pick<MovePlan, "numbers" | "counter" | "machineCounters"> {
  const tasks = rows.rows.tasks;
  const ids = JSON.stringify(tasks.map((t) => String(t.id)));
  // A pointer this board kept when the task left it before: its number here is its own again.
  const back = new Map(
    all(target, `SELECT task_id, number, number_prefix FROM moved_tasks WHERE task_id ${IN}`, ids).map((p) => [
      String(p.task_id),
      { prefix: String(p.number_prefix), number: Number(p.number) },
    ]),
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
  const keep = (id: string, prefix: string, number: number, movedFrom: MovedFrom | null) => {
    numbers.set(id, { prefix, number, movedFrom });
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
      keep(id, before.prefix, before.number, same ? movedFromOf(task) : null);
    } else if (free(prefix, number) && (prefix === "" || samePrefix(prefix))) {
      keep(id, prefix, number, movedFromOf(task));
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
    keep(String(task.id), "", counter, { board: fromBoard, ...numbered(task), at });
  }
  return { numbers, counter, machineCounters };
}

/** What a task already said of where it was renumbered from, kept while its number stays. */
function movedFromOf(task: Row): MovedFrom | null {
  if (typeof task.moved_from_json !== "string") return null;
  try {
    return JSON.parse(task.moved_from_json) as MovedFrom;
  } catch {
    return null;
  }
}

/** Custom models (`{"profile": id}`) the project or its tasks name that the other board has none of. */
function missingProfiles(rows: ProjectRows, target: Db): string[] {
  const used = new Set<string>();
  const columns = [
    rows.project.review_model_json,
    ...rows.rows.tasks.flatMap((t) => [t.review_model_json, t.operation_models_json]),
  ];
  for (const value of columns) {
    if (typeof value !== "string") continue;
    for (const match of value.matchAll(/"profile":"([^"]+)"/g)) used.add(match[1]!);
  }
  if (used.size === 0) return [];
  const stored = get(target, "SELECT value_json FROM settings WHERE key = 'modelProfiles'")?.value_json;
  let theirs: Array<{ id?: unknown }> = [];
  try {
    theirs = typeof stored === "string" ? (JSON.parse(stored) as Array<{ id?: unknown }>) : [];
  } catch {
    // None to compare with.
  }
  const ids = new Set(theirs.map((p) => p.id));
  return [...used].filter((id) => !ids.has(id)).map((id) => `The custom model ${id}`);
}

/** Plans the move of `rows` from `source` onto `target`. `into`: the project there the owner chose to put the tasks in. */
export function planMove(
  source: Db,
  target: Db,
  rows: ProjectRows,
  { into, fromBoard, at }: { into: string | null; fromBoard: string; at: string },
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
  return {
    existing: sameProject(target, rows.project),
    into,
    ...numbersFor(source, target, rows, fromBoard, at),
    tasksThere: all(target, `SELECT number, number_prefix, title FROM tasks WHERE id ${IN} ORDER BY number`, ids).map(
      named,
    ),
    labelColors: missing("label_colors", "label", rows.labelColors),
    templates: missing("task_templates", "id", rows.boardTemplates),
    automations: missing("sail_custom", "id", rows.customAutomations),
    skills: missing("skills", "name", rows.automationSkills),
    fallbacks: missingProfiles(rows, target),
  };
}

/** The links the move drops, as the preview lists them. */
export function lostLinks(source: Db, rows: ProjectRows): LostLink[] {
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
export function flagsOff(source: Db, rows: ProjectRows): Array<{ id: string; label: string }> {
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

/** Why the plan can't be carried out: tasks that are there already, or a project there that it would clash with. */
export function planRefusals(plan: MovePlan, toName: string): ProjectMoveRefusal[] {
  const refusals: ProjectMoveRefusal[] = [];
  if (plan.tasksThere.length > 0) {
    refusals.push({
      kind: "tasks-there",
      message: `Some of its tasks are on "${toName}" already, as a backup or Move tasks… put them there. Delete them there for good first.`,
      items: plan.tasksThere,
    });
  }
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
      folder: "has the same folder",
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
