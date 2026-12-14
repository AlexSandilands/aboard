import { z } from "zod";

// Where a task runs (docs/features/fleet.md#choosing-the-machine): this machine, or a connected machine
// that the task is handed to when it starts. The task's own choice wins, then its project's default, then this machine.

/** `runOn` for this machine, said outright: a task set to it doesn't follow its project's default. */
export const RUN_HERE = "here";

/** A connected machine's id, or `here`. */
export const RunOn = z.string().trim().min(1).max(200);
export type RunOn = z.infer<typeof RunOn>;

/**
 * `PUT /api/tasks/:id/run-on`: null follows the project's default again. `handOver` (the task panel's pick) also hands
 * the task to the machine it now runs on, at once (ADR 0023); without it only the choice is saved.
 */
export const SetRunOnInput = z.object({ runOn: RunOn.nullable(), handOver: z.boolean().optional() });
export type SetRunOnInput = z.infer<typeof SetRunOnInput>;

export interface ResolvedRunOn {
  /** The connected machine the task runs on; null for this machine. */
  machineId: string | null;
  /** Whose choice it is: the task's own, its project's default, or nobody's (this machine). */
  source: "task" | "project" | "board";
}

/**
 * Where a task runs: its own choice, else its project's default, else this machine. A machine that is no longer
 * connected to the board (`known` says which are) counts as no choice, so the next one down decides.
 */
export function resolveRunOn(
  taskRunOn: string | null | undefined,
  projectRunOn: string | null | undefined,
  known: (machineId: string) => boolean,
): ResolvedRunOn {
  const pick = (value: string | null | undefined): string | null | undefined => {
    if (!value) return undefined;
    if (value === RUN_HERE) return null;
    return known(value) ? value : undefined;
  };
  const own = pick(taskRunOn);
  if (own !== undefined) return { machineId: own, source: "task" };
  const fromProject = pick(projectRunOn);
  if (fromProject !== undefined) return { machineId: fromProject, source: "project" };
  return { machineId: null, source: "board" };
}

/** A task that has started stays where it started; only one in Backlog or Planned can be pointed elsewhere. */
export function runOnLocked(task: { status: string; hold?: unknown }): boolean {
  return !!task.hold || (task.status !== "backlog" && task.status !== "planned");
}

/**
 * Whether a session started on the task hands it to the machine it is set to run on first (ADR 0020): a code task in
 * Backlog that no machine holds. A Planned task starts the normal way (Sail's Start planned), and a started one
 * stays where it started. On a cloud server (`inCloud`) a Planned task goes too: a session can't start anywhere else.
 */
export function handsOverAtLaunch(
  task: {
    status: string;
    hold?: unknown;
    kind?: string;
    manual?: boolean;
    archivedAt?: string | null;
  },
  inCloud = false,
): boolean {
  const waits = task.status === "backlog" || (inCloud && task.status === "planned");
  return waits && !task.hold && task.kind !== "epic" && !task.manual && !task.archivedAt;
}

/**
 * Whether a cloud server's task is one that needs a machine chosen before it can start: a code task in Planned that no
 * machine holds and `machineId` (resolveRunOn) names none for.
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
): boolean {
  return (
    machineId === null &&
    task.status === "planned" &&
    !task.hold &&
    task.kind !== "epic" &&
    !task.manual &&
    !task.archivedAt
  );
}

// Moving a started task (#234, ADR 0020): a session that writes code, started from the hand-off window on another
// machine than the one with the task's code, moves the task there first. The board checks the machine with the code
// before it does, and refuses while work there isn't pushed or an agent is still at work on it.

/** The machine with the task's code: the one that holds it, else null for this board. */
export function codeMachineOf(task: { hold?: { machineId: string } | null }): string | null {
  return task.hold?.machineId ?? null;
}

/**
 * Whether a session that writes code may move the task to another machine: a code task that has started (or that a
 * machine holds), whose Run on is otherwise locked. Before that, Run on picks the machine (handsOverAtLaunch).
 */
export function movesForCode(task: {
  status: string;
  hold?: unknown;
  kind?: string;
  manual?: boolean;
  archivedAt?: string | null;
}): boolean {
  return runOnLocked(task) && task.kind !== "epic" && !task.manual && !task.archivedAt;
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
});
export type TaskCodeState = z.infer<typeof TaskCodeState>;
