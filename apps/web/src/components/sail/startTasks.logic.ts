import {
  isUnapproved,
  originText,
  taskLabel,
  taskTarget,
  waitsToStart,
  type TaskGate,
  type TaskSummary,
} from "@repo/contracts";
import type { Placement } from "~/components/task/runOn.logic";

// The "Start these tasks?" window (ADR 0053): the tasks Sail is on for that wait for the owner's yes. A yes is given to
// what a row showed, never to what the task says by the time it is sent.

/** The tasks that wait, in number order: what the window lists and Needs attention counts. */
export const tasksToStart = (tasks: readonly TaskSummary[]): TaskSummary[] =>
  tasks.filter(waitsToStart).sort((a, b) => a.number - b.number);

/** Whether Sail may merge its pull request without the owner: an epic's branch takes its tasks' unasked. */
export const sailMayMerge = (task: TaskSummary): boolean =>
  task.autoMerge === true || taskTarget(task).source === "epic";

/** A task as its row showed it, and whether it was ticked then. */
interface Look {
  version: string | null;
  merges: boolean;
  ticked: boolean;
}

/** What the owner has been shown since the window opened, by task id. */
export type StartLooks = Readonly<Record<string, Look>>;

const lookAt = (task: TaskSummary, ticked: boolean): Look => ({
  version: task.gate?.version ?? null,
  merges: sailMayMerge(task),
  ticked,
});

/**
 * The window opens: every task it hasn't shown is ticked. `kept` is what it showed before the owner went to read one of
 * them, so coming back keeps their ticks and still says what changed.
 */
export const looksOnOpen = (kept: StartLooks, waiting: readonly TaskSummary[]): StartLooks =>
  Object.fromEntries(waiting.map((task) => [task.id, kept[task.id] ?? lookAt(task, true)]));

/** The owner ticks or unticks tasks as their rows show them now, which is what a yes is then for. */
export const withTicks = (looks: StartLooks, tasks: readonly TaskSummary[], ticked: boolean): StartLooks => ({
  ...looks,
  ...Object.fromEntries(tasks.map((task) => [task.id, lookAt(task, ticked)])),
});

export interface StartRow {
  task: TaskSummary;
  merges: boolean;
  /** Never for one that changed, or that wasn't there when the window opened, until the owner ticks it. */
  ticked: boolean;
  mark: "changed" | "new" | null;
}

/** Tasks already answered, by id, with the version the answer was for: gone from the list before the board says so. */
export type Answered = Readonly<Record<string, string | null>>;

/** The rows: the tasks waiting now, against what the owner was shown. One that started or went is simply not there. */
export function startRows(waiting: readonly TaskSummary[], looks: StartLooks, answered: Answered = {}): StartRow[] {
  return waiting.flatMap((task) => {
    const now = lookAt(task, false);
    if (task.id in answered && answered[task.id] === now.version) return [];
    const look = looks[task.id];
    const same = look !== undefined && look.version === now.version && look.merges === now.merges;
    const mark = look === undefined ? "new" : same ? null : "changed";
    return [{ task, merges: now.merges, ticked: same && look.ticked, mark }];
  });
}

/** What Select all ticks: not one that changed, which needs a look of its own. */
export const tickableAtOnce = (rows: readonly StartRow[]): TaskSummary[] =>
  rows.flatMap((row) => (row.mark === "changed" ? [] : [row.task]));

/** Where a task came from, for its row. */
export const fromText = (gate: TaskGate | null | undefined): string | null =>
  gate?.origin ? `From ${originText(gate.origin)}` : null;

/** Where it will run; null while the board's machines aren't loaded, when a chosen one would read as none. */
export function machineText(placement: Placement | null): string {
  if (!placement) return "Its machine isn't loaded yet";
  switch (placement.state) {
    case "will":
      return placement.machine.name;
    case "held":
      return placement.machineName;
    case "any":
      return "Any machine";
    case "here":
    case "ran":
      return "No machine chosen";
  }
}

/** What became of one task's yes. `changed`: the server took the flag but approved nothing, as it reads differently now. */
export type StartOutcome = "approved" | "changed" | "failed";

/** The server approves only the version it was sent, and says so in the task it answers with. */
export const outcomeOf = (reply: Pick<TaskSummary, "gate">): StartOutcome =>
  isUnapproved(reply) ? "changed" : "approved";

const count = (n: number): string => `${n} task${n === 1 ? "" : "s"}`;
const listed = (tasks: readonly TaskSummary[]): string => tasks.map((t) => taskLabel(t)).join(", ");

export interface StartResult {
  title: string;
  /** Which ones weren't, and why; null when all went through. */
  problem: string | null;
}

/** What the window says after Start: how many were approved, and which weren't. */
export function startResult(answers: ReadonlyArray<{ task: TaskSummary; outcome: StartOutcome }>): StartResult {
  const of = (outcome: StartOutcome) => answers.filter((a) => a.outcome === outcome).map((a) => a.task);
  const [approved, changed, failed] = [of("approved"), of("changed"), of("failed")];
  if (approved.length === answers.length)
    return { title: `Approved ${count(approved.length)} for Sail to start`, problem: null };
  const problems = [
    changed.length > 0
      ? `${listed(changed)} changed since you read ${changed.length === 1 ? "it, so it still waits" : "them, so they still wait"}.`
      : null,
    failed.length > 0 ? `${listed(failed)} couldn't be saved. Try again.` : null,
  ];
  return {
    title: `Approved ${approved.length} of ${count(answers.length)}`,
    problem: problems.filter(Boolean).join(" "),
  };
}

/** What it says after Don't start these. */
export function dontStartResult(answers: ReadonlyArray<{ task: TaskSummary; outcome: StartOutcome }>): StartResult {
  const failed = answers.filter((a) => a.outcome === "failed").map((a) => a.task);
  const off = answers.length - failed.length;
  if (failed.length === 0) return { title: `Turned Sail off for ${count(off)}`, problem: null };
  return {
    title: `Turned Sail off for ${off} of ${count(answers.length)}`,
    problem: `${listed(failed)} couldn't be saved. Try again.`,
  };
}

/** The button: "Start 19 tasks". */
export const startLabel = (n: number): string => (n === 0 ? "Start tasks" : `Start ${count(n)}`);

/** The row at the top of Needs attention. */
export const waitingTitle = (n: number): string => `${count(n)} ${n === 1 ? "waits" : "wait"} for your yes to start`;
