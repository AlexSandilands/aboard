import { z } from "zod";
import { ApprovingVersion } from "../access/approvals.ts";

// Where a task runs (docs/features/fleet.md#choosing-the-machine): this machine, or a connected machine
// that the task is handed to when it starts. The task's own choice wins, then its epic's (a cloud board's), then its
// project's default, then this machine. On a cloud board each of them can also be Any machine, or a list of machines:
// the board picks one when the task goes (machinePick.ts, ADRs 0039, 0054).

/** `runOn` for this machine, said outright: a task set to it doesn't follow its project's default. */
export const RUN_HERE = "here";

/** `runOn` for Any machine: a cloud board picks a ready machine with room when the task goes (ADR 0039). */
export const ANY_MACHINE = "any";

/** A connected machine's id, `here`, `any`, or a list of machines (`machineListValue`), which is why it may be long. */
export const RunOn = z.string().trim().min(1).max(4000);
export type RunOn = z.infer<typeof RunOn>;

/**
 * Any machine with fewer to choose from (ADR 0054): `only` these machines, or any `except` these. Kept in the same place
 * as the other choices, as `only:<id>,<id>` or `except:<id>,<id>`.
 */
export interface MachineList {
  mode: "only" | "except";
  /** Sorted, each once, so the same machines always read the same (an approval compares the text). */
  ids: string[];
}

/** The `runOn` value of a list. */
export const machineListValue = (mode: MachineList["mode"], ids: readonly string[]): string =>
  `${mode}:${[...new Set(ids)].sort().join(",")}`;

/** The list a `runOn` value is; null for any other choice. */
export function machineListOf(runOn: string | null | undefined): MachineList | null {
  const [, mode, rest] = /^(only|except):(.*)$/s.exec(runOn ?? "") ?? [];
  if (!mode) return null;
  const ids = rest!
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  return { mode: mode as MachineList["mode"], ids: [...new Set(ids)].sort() };
}

/** Whether the board picks the machine as the task goes: Any machine, or a list. */
export const isPickedByBoard = (runOn: string | null | undefined): boolean =>
  runOn === ANY_MACHINE || machineListOf(runOn) !== null;

/** Whether a list lets this machine take the task; no list (Any machine) lets every one. */
export const listAllows = (list: MachineList | null | undefined, machineId: string): boolean =>
  !list || list.ids.includes(machineId) === (list.mode === "only");

/** Whether a list lets none of these machines, the board's, take the task: only another choice, or machine, gets it going. */
export const listAllowsNone = (list: MachineList, machineIds: Iterable<string>): boolean =>
  ![...machineIds].some((id) => listAllows(list, id));

/** `runOn` with the machine `from` as `to`: the install of one took the other's place. Any other value as it is. */
export function withMachineReplaced(runOn: string, from: string, to: string): string {
  if (runOn === from) return to;
  const list = machineListOf(runOn);
  if (!list?.ids.includes(from)) return runOn;
  return machineListValue(
    list.mode,
    list.ids.map((id) => (id === from ? to : id)),
  );
}

/** Names joined for a sentence: "a, b or c", and past three "a, b or 2 more". `full` names every one. */
function joinNames(names: readonly string[], word: "or" | "and", full: boolean): string {
  const shown = full || names.length <= 3 ? names : [...names.slice(0, 2), `${names.length - 2} more`];
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} ${word} ${shown.at(-1)}`;
}

/**
 * A list in a few words: "Engine or Bridge", "Any but shuttle". `machines` are the board's, whose order the names go in;
 * one that was removed isn't named. `full` names every machine, for a title or the Logbook.
 */
export function machineListText(
  list: MachineList,
  machines: readonly { id: string; name: string }[],
  opts: { full?: boolean } = {},
): string {
  const names = machines.filter((m) => list.ids.includes(m.id)).map((m) => m.name);
  if (list.mode === "only") return names.length > 0 ? joinNames(names, "or", !!opts.full) : "No machine left";
  return names.length > 0 ? `Any but ${joinNames(names, "and", !!opts.full)}` : "Any machine";
}

/** A list inside a sentence, after "on", with every machine named: "Engine or Bridge", "any machine but shuttle". */
export function machineListPhrase(list: MachineList, machines: readonly { id: string; name: string }[]): string {
  const names = machines.filter((m) => list.ids.includes(m.id)).map((m) => m.name);
  if (list.mode === "only") return names.length > 0 ? joinNames(names, "or", true) : "machines that have been removed";
  return names.length > 0 ? `any machine but ${joinNames(names, "and", true)}` : "any machine";
}

/** Why a list leaves no machine to pick from, in a sentence with no full stop. */
export const emptyListReason = (list: MachineList): string =>
  list.mode === "only"
    ? "every machine it was set to run on has been removed; choose others"
    : "it is set to run on any machine except the ones this board has";

/**
 * `PUT /api/tasks/:id/run-on`: null follows the epic's or project's default again. `handOver` (a pick
 * from the panel of a task shown as started, on no machine) puts it on the machine picked, at once (`goesAtPick`), with
 * `approving` the task's version as shown, which a start needs from its owner. Any other pick is only saved, and refused
 * when the task has started meanwhile. On a cloud board an epic takes it too, for
 * its tasks that don't choose themselves.
 */
export const SetRunOnInput = z.object({
  runOn: RunOn.nullable(),
  handOver: z.boolean().optional(),
  approving: ApprovingVersion.optional(),
});
export type SetRunOnInput = z.infer<typeof SetRunOnInput>;

/** Whose choice decides where a task runs: its own, its epic's, its project's, or nobody's (this machine). */
export type RunOnSource = "task" | "epic" | "project" | "board";

export interface ResolvedRunOn {
  /** The connected machine the task runs on; null for this machine, and for Any machine until one is picked. */
  machineId: string | null;
  /** Whose choice it is. */
  source: RunOnSource;
  /** The choice is Any machine, or a list: a cloud board picks the machine when the task goes. */
  any: boolean;
  /** The choice is a list: the pick keeps to it. Absent for any other choice. */
  list?: MachineList;
}

/**
 * The choice a task follows, as it is stored, and whose it is: its own, else its epic's, else its project's; null for
 * none. A machine that is no longer connected to the board (`known` says which are) counts as no choice, so the next one
 * down decides. Any machine is a choice, and so is a list, even once every machine on it was removed: the task waits
 * then, rather than go where the next one down says.
 */
export function chosenRunOn(
  taskRunOn: string | null | undefined,
  projectRunOn: string | null | undefined,
  known: (machineId: string) => boolean,
  epicRunOn?: string | null,
): { runOn: string; source: Exclude<RunOnSource, "board"> } | null {
  const chosen = (value: string | null | undefined): value is string =>
    !!value && (value === RUN_HERE || isPickedByBoard(value) || known(value));
  if (chosen(taskRunOn)) return { runOn: taskRunOn, source: "task" };
  // An epic says nothing of this machine: `here` is a task's alone.
  if (epicRunOn !== RUN_HERE && chosen(epicRunOn)) return { runOn: epicRunOn, source: "epic" };
  return chosen(projectRunOn) ? { runOn: projectRunOn, source: "project" } : null;
}

/**
 * Where a task runs, by the choice it follows (`chosenRunOn`), else this machine. For Any machine and a list, `any` says
 * so, and `machineId` is null until the board picks one.
 */
export function resolveRunOn(
  taskRunOn: string | null | undefined,
  projectRunOn: string | null | undefined,
  known: (machineId: string) => boolean,
  epicRunOn?: string | null,
): ResolvedRunOn {
  const chosen = chosenRunOn(taskRunOn, projectRunOn, known, epicRunOn);
  if (!chosen) return { machineId: null, source: "board", any: false };
  const { runOn, source } = chosen;
  const list = machineListOf(runOn);
  if (list) return { machineId: null, source, any: true, list };
  if (runOn === ANY_MACHINE) return { machineId: null, source, any: true };
  return { machineId: runOn === RUN_HERE ? null : runOn, source, any: false };
}

/**
 * Whether where the task runs can't be picked any more: a machine holds it, or it is finished. One that started with no
 * machine (a card dragged by hand) still takes a pick, which puts it there at once (`goesAtPick`).
 */
export function runOnLocked(task: { status: string; hold?: unknown }): boolean {
  return !!task.hold || task.status === "done";
}

/** Whether picking a machine puts the task on it at once: a started code task that no machine holds. */
export function goesAtPick(task: {
  status: string;
  hold?: unknown;
  kind?: string;
  manual?: boolean;
  archivedAt?: string | null;
}): boolean {
  const started = task.status === "in_progress" || task.status === "review";
  return started && !task.hold && task.kind !== "epic" && !task.manual && !task.archivedAt;
}

/**
 * Whether a session started on the task hands it to the machine it is set to run on first (ADR 0020): a code task in
 * Backlog or Planned that no machine holds, since Cortex can't start a session anywhere else. A started one stays
 * where it started.
 */
export function handsOverAtLaunch(task: {
  status: string;
  hold?: unknown;
  kind?: string;
  manual?: boolean;
  archivedAt?: string | null;
}): boolean {
  const waits = task.status === "backlog" || task.status === "planned";
  return waits && !task.hold && task.kind !== "epic" && !task.manual && !task.archivedAt;
}

/**
 * Whether a cloud server's task is one that needs a machine chosen before it can start: a code task in Planned that no
 * machine holds and `machineId` (resolveRunOn) names none for. One on Any machine (`any`) has its choice: the board picks.
 */
export function needsMachine(
  task: {
    status: string;
    hold?: unknown;
    kind?: string;
    manual?: boolean;
    archivedAt?: string | null;
  },
  machineId: string | null,
  any = false,
): boolean {
  return (
    machineId === null &&
    !any &&
    task.status === "planned" &&
    !task.hold &&
    task.kind !== "epic" &&
    !task.manual &&
    !task.archivedAt
  );
}

// Moving a started task (ADR 0020): a session that writes code, started from the hand-off window on another
// machine than the one with the task's code, moves the task there first. The board checks the machine with the code
// before it does, and refuses while work there isn't pushed or an agent is still at work on it.

/** The machine with the task's code: the one that holds it, else null for this board. */
export function codeMachineOf(task: { hold?: { machineId: string } | null }): string | null {
  return task.hold?.machineId ?? null;
}

/**
 * Whether a session that writes code may move the task to another machine: a code task that has started (or that a
 * machine holds). Before that, Run on picks the machine (handsOverAtLaunch).
 */
export function movesForCode(task: {
  status: string;
  hold?: unknown;
  kind?: string;
  manual?: boolean;
  archivedAt?: string | null;
}): boolean {
  const waits = task.status === "backlog" || task.status === "planned";
  return (!!task.hold || !waits) && task.kind !== "epic" && !task.manual && !task.archivedAt;
}

/**
 * Why a move is refused. `offline`: the machine with the code can't be reached, so it can be taken back by force.
 * `outdated`: it can't say what is pushed (an older runner). `destination`: the new machine can't take the task.
 * `project`: its project waits to be archived or deleted once its held tasks are back.
 */
export const MoveRefusal = z.enum(["unpushed", "dirty", "live", "offline", "outdated", "destination", "project"]);
export type MoveRefusal = z.infer<typeof MoveRefusal>;

/** `GET /api/tasks/:id/move?to=<machine id|here>`: whether the task can move there for a session that writes code. */
export const MoveCheck = z.object({
  /** Where the code is now, and where it would go: a machine's id and name, or null and "this machine". */
  from: z.object({ machineId: z.string().nullable(), name: z.string() }),
  to: z.object({ machineId: z.string().nullable(), name: z.string() }),
  /** The task's branch as the machine with the code knows it; null when it has none yet. */
  branch: z.string().nullable(),
  /** Null when it can move; else why not, in the window's words. */
  refusal: z.object({ reason: MoveRefusal, headline: z.string(), detail: z.string() }).nullable(),
});
export type MoveCheck = z.infer<typeof MoveCheck>;

/**
 * `GET /fleet/tasks/:id/code` (a runner, for a task it holds), and the board's own look when the code is here: what
 * the machine with the task's code has that origin doesn't. A move waits until both lists are empty.
 */
export const TaskCodeState = z.object({
  /** The task's branch to carry on from: its PR's head, else the branch its latest work is on; null when none. */
  branch: z.string().nullable(),
  /** Its branches with commits no branch of origin has (as that checkout last fetched origin). */
  unpushed: z.array(z.object({ branch: z.string(), commits: z.number().int().positive() })),
  /** Its worktrees with changes not committed. */
  dirty: z.array(z.object({ path: z.string(), branch: z.string().nullable(), files: z.number().int().positive() })),
  /**
   * The newest commit on each of its branches this machine has, pushed or not: when it was made and its subject. Only
   * when asked for (a `CodeStateRequest`, Orchestrate's machine_status); a move check leaves it out.
   */
  lastCommits: z.array(z.object({ branch: z.string(), at: z.string(), subject: z.string() })).optional(),
  /**
   * With `lastCommits`: the machine has no folder for the project, so it read nothing, and `branch` is only the one the
   * task's links name, not checked on origin.
   */
  noCheckout: z.literal(true).optional(),
  /** Worktrees where `git status` failed: whether they hold uncommitted changes is unknown, never "none". */
  unreadDirty: z.array(z.string()).optional(),
  /** Branches whose commits origin doesn't have couldn't be counted: whether they are pushed is unknown. */
  unreadUnpushed: z.array(z.string()).optional(),
});
export type TaskCodeState = z.infer<typeof TaskCodeState>;
