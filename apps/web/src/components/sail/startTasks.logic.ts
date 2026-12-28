import {
  checkChoice,
  isUnapproved,
  mergesUnasked,
  originText,
  taskLabel,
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

/** A task as its row showed it, and whether it was ticked then. */
interface Look {
  version: string | null;
  merges: boolean;
  ticked: boolean;
  /** It came in, or left the list and came back, since the window opened, and the owner hasn't ticked or unticked it since. */
  arrived?: boolean;
}

/** What the owner has been shown since the window opened, by task id. */
export type StartLooks = Readonly<Record<string, Look>>;

const lookAt = (task: TaskSummary, ticked: boolean): Look => ({
  version: task.gate?.version ?? null,
  merges: mergesUnasked(task) !== null,
  ticked,
});

/**
 * The window opens, with every task ticked. `kept` is what it showed before the owner went to read one of them: while any
 * of those still waits this is the same review, so their ticks stay, what changed is still told, and one that came in
 * meanwhile is as unticked as if the window had stayed open.
 */
export function looksOnOpen(kept: StartLooks, waiting: readonly TaskSummary[]): StartLooks {
  const back = waiting.filter((task) => task.id in kept);
  if (back.length > 0) return withArrivals(withDepartures(kept, waiting), waiting);
  return Object.fromEntries(waiting.map((task) => [task.id, lookAt(task, true)]));
}

/**
 * Notes the tasks that came in while the window is open as their rows first show them, unticked, so a later change to one is
 * told like any other's. The same object when there are none.
 */
export function withArrivals(looks: StartLooks, waiting: readonly TaskSummary[]): StartLooks {
  const arrivals = waiting.filter((task) => !(task.id in looks));
  if (arrivals.length === 0) return looks;
  return { ...looks, ...Object.fromEntries(arrivals.map((t) => [t.id, { ...lookAt(t, false), arrived: true }])) };
}

/**
 * Takes the tick off these for good: one flagged again after the owner answered it, or after it left the list, is another
 * request, though its version is the same. The same object when there is nothing to take off.
 */
export function withoutTicks(looks: StartLooks, ids: readonly string[]): StartLooks {
  const gone = ids.flatMap((id) => {
    const look = looks[id];
    return look && !look.arrived ? [[id, { ...look, ticked: false, arrived: true }] as const] : [];
  });
  return gone.length === 0 ? looks : { ...looks, ...Object.fromEntries(gone) };
}

/** Takes the tick off the tasks that left the list, for when they come back. */
export function withDepartures(looks: StartLooks, waiting: readonly TaskSummary[]): StartLooks {
  const there = new Set(waiting.map((task) => task.id));
  return withoutTicks(
    looks,
    Object.keys(looks).filter((id) => !there.has(id)),
  );
}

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

/** Drops the answered ones the board has taken off the list, so one flagged again shows. The same object when none went. */
export function stillAnswered(answered: Answered, waiting: readonly TaskSummary[]): Answered {
  const there = new Set(waiting.map((task) => task.id));
  const kept = Object.entries(answered).filter(([id]) => there.has(id));
  return kept.length === Object.keys(answered).length ? answered : Object.fromEntries(kept);
}

/** When the task will check with the owner, as their yes to it covers that too. Short, so a row's facts stay on a line. */
export function checkText({ task, merges }: Pick<StartRow, "task" | "merges">): string {
  switch (checkChoice(task)) {
    case "never":
      return "Never checks with you";
    case "before_merge":
      return "You merge it";
    case "with_epic":
      return "Goes in with the epic";
    case "mockup_first":
      // A mockup is the only stop there is where the task then goes into its epic's branch by itself.
      return merges ? "Mockup first, then with the epic" : "Mockup first";
  }
}

/** The rows: the tasks waiting now, against what the owner was shown. One that started or went is simply not there. */
export function startRows(waiting: readonly TaskSummary[], looks: StartLooks, answered: Answered = {}): StartRow[] {
  return waiting.flatMap((task) => {
    const now = lookAt(task, false);
    if (task.id in answered && answered[task.id] === now.version) return [];
    const look = looks[task.id];
    const same = look !== undefined && look.version === now.version && look.merges === now.merges;
    const mark = look === undefined || (same && look.arrived) ? "new" : same ? null : "changed";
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
    case "any": {
      // Every machine by name: a yes covers which ones it may go to.
      const { list } = placement;
      return list ? (list.empty ? list.short : list.phrase.replace(/^any\b/, "Any")) : "Any machine";
    }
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

export type StartAnswers = ReadonlyArray<{ task: TaskSummary; outcome: StartOutcome }>;

/** Splits the ones that didn't go through by whether their row is still there to try again. */
function leftOver(answers: StartAnswers, rows: readonly StartRow[]) {
  const listedNow = new Set(rows.map((row) => row.task.id));
  const problems = answers.filter((a) => a.outcome !== "approved");
  const of = (outcome: StartOutcome) =>
    problems.filter((a) => a.outcome === outcome && listedNow.has(a.task.id)).map((a) => a.task);
  const gone = problems.filter((a) => !listedNow.has(a.task.id)).map((a) => a.task);
  return { changed: of("changed"), failed: of("failed"), gone };
}

const failedText = (failed: readonly TaskSummary[]): string | null =>
  failed.length > 0 ? `${listed(failed)} couldn't be saved. Try again.` : null;
/** Archived, deleted, started or answered elsewhere: the board only shows that it no longer waits. */
const goneText = (gone: readonly TaskSummary[]): string | null =>
  gone.length > 0
    ? `${listed(gone)} left the list meanwhile, so there is nothing to try again for ${gone.length === 1 ? "it" : "them"}.`
    : null;

/** What the window says after Start: how many were approved, and what became of the others, by the `rows` there now. */
export function startResult(answers: StartAnswers, rows: readonly StartRow[]): StartResult {
  const approved = answers.filter((a) => a.outcome === "approved").length;
  if (approved === answers.length) return { title: `Approved ${count(approved)} for Sail to start`, problem: null };
  const { changed, failed, gone } = leftOver(answers, rows);
  const problems = [
    changed.length > 0
      ? `${listed(changed)} changed since you read ${changed.length === 1 ? "it, so it still waits" : "them, so they still wait"}.`
      : null,
    failedText(failed),
    goneText(gone),
  ];
  return {
    title: `Approved ${approved} of ${count(answers.length)}`,
    problem: problems.filter(Boolean).join(" "),
  };
}

/** What it says after Don't start these. */
export function dontStartResult(answers: StartAnswers, rows: readonly StartRow[]): StartResult {
  const off = answers.filter((a) => a.outcome === "approved").length;
  if (off === answers.length) return { title: `Turned Sail off for ${count(off)}`, problem: null };
  const { failed, gone } = leftOver(answers, rows);
  return {
    title: `Turned Sail off for ${off} of ${count(answers.length)}`,
    problem: [failedText(failed), goneText(gone)].filter(Boolean).join(" "),
  };
}

/** The button: "Start 19 tasks". */
export const startLabel = (n: number): string => (n === 0 ? "Start tasks" : `Start ${count(n)}`);

/** The row at the top of Needs attention. */
export const waitingTitle = (n: number): string => `${count(n)} ${n === 1 ? "waits" : "wait"} for your yes to start`;
