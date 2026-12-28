import { z } from "zod";
import { taskTarget, type TargetFields } from "./delivery.ts";
import type { TaskDetail, TaskSummary } from "./schemas.ts";

// When a task checks with the user ("Check with me" on the board, docs/features/task-lifecycle.md#check-with-me). It is
// stored as two flags: `autoMerge`, which is all that anything that merges reads, and `mockupFirst`, which only tells
// agents what to do. The server never stores both on.

/** What somebody picks for a task, as the MCP tools take it. */
export const CheckWithUser = z.enum(["never", "before_merge", "mockup_first"]);
export type CheckWithUser = z.infer<typeof CheckWithUser>;

/** What a task shows: `with_epic` stands in for never and before_merge where it goes into its epic's own branch. */
export type CheckChoice = CheckWithUser | "with_epic";

/** The flags behind the choice. Partial, as a prompt may know only part of a task; what is missing isn't set. */
export type CheckFields = Partial<Pick<TaskSummary, "autoMerge" | "mockupFirst">> & TargetFields;

/** Whether Sail merges the task into its epic's branch without asking, whatever `autoMerge` says (`mergesUnasked`). */
const goesWithEpic = (task: TargetFields): boolean => taskTarget(task).source === "epic";

/** Whether a task has the choice at all: an epic has no pull request of its own, and a task for a person no agent. */
export const hasCheckChoice = (task: Pick<TargetFields, "kind" | "manual">): boolean =>
  task.kind !== "epic" && !task.manual;

/** When the task checks with the user, as every screen and text says it. */
export function checkChoice(task: CheckFields): CheckChoice {
  if (task.mockupFirst && hasCheckChoice(task)) return "mockup_first";
  if (goesWithEpic(task)) return "with_epic";
  return task.autoMerge === true ? "never" : "before_merge";
}

/** The choices to offer for a task, in the order they are listed. */
export const checkChoices = (task: TargetFields): readonly CheckChoice[] =>
  goesWithEpic(task) ? ["with_epic", "mockup_first"] : ["never", "before_merge", "mockup_first"];

/**
 * What to store for a choice. Both flags are named, so nothing of the choice before is left. `before_merge` stores a
 * false, which nothing that merges tells from null: it says the user was asked (`isCheckChosen`).
 */
export const checkFlags = (choice: CheckChoice): { autoMerge: boolean | null; mockupFirst: boolean } => ({
  autoMerge: choice === "never" ? true : choice === "before_merge" ? false : null,
  mockupFirst: choice === "mockup_first",
});

/** Whether the user has said when the task checks with them, rather than it following the default. */
export const isCheckChosen = (task: CheckFields): boolean => typeof task.autoMerge === "boolean" || !!task.mockupFirst;

/** The choice's name, and what it means in a line, as the user reads it. */
export const CHECK_CHOICES: Record<CheckChoice, { label: string; hint: string }> = {
  never: { label: "Never", hint: "Sail merges it once it's reviewed and the checks pass" },
  before_merge: { label: "Before it merges", hint: "You look at it and merge it" },
  with_epic: { label: "With the epic", hint: "Goes into the epic's branch. You check the epic's pull request" },
  mockup_first: { label: "Mockup first", hint: "You pick a version of a mockup before it's built" },
};

/** The step's title, as every text that asks for it writes it. */
export const PICK_STEP = "The user picks a version";

/**
 * Titles an agent may write instead: the user picks something a mockup has versions of, or is waited for or asked. Strict,
 * as build steps speak of picks and choices too ("Build the picked version", "Store the user's choice").
 */
const PICK_WORDS =
  /\b(?:user|owner)\b.*\b(?:pick|choos|chose|choice).*\b(?:version|mock-?up|design|direction)s?\b|^(?:wait for|get|ask for)\b.*\b(?:user|owner)\b.*\b(?:pick|choose|choice)$/i;

const isPickTitle = (title: string): boolean => title.trim() === PICK_STEP || PICK_WORDS.test(title.trim());

/** The step at which the user picks: the one titled so, else the first that reads like it. A build step never is, once there is one. */
function pickStep(task: Pick<TaskDetail, "phases">) {
  const steps = task.phases.flatMap((phase) => phase.steps);
  return steps.find((step) => step.title.trim() === PICK_STEP) ?? steps.find((step) => isPickTitle(step.title));
}

/** Whether a Mockup first task's plan has the step at which its agent stops for the user's pick. */
export const hasPickStep = (task: Pick<TaskDetail, "phases">): boolean => pickStep(task) !== undefined;

/** Whether the user has picked, as the plan says it: that step is finished. */
export function pickIsMade(task: Pick<TaskDetail, "phases">): boolean {
  const status = pickStep(task)?.status;
  return status === "done" || status === "skipped";
}

/**
 * How a Mockup first task is worked on, for the agent that does. The whole of it is done in one session, with a stop for
 * the pick, and the task stays in In Progress until there is code: moved to Review, the mockup itself would be reviewed.
 */
export const MOCKUP_FIRST_WORK =
  `This task is set to Mockup first: the user picks a version of a mockup before anything is built. Unless the plan shows ` +
  `the pick is made, make only the mockup, publish it as a page they can open from any device, and at the step ` +
  `"${PICK_STEP}" (add it if the plan has none) mark the step blocked with a note, call request_attention with the link ` +
  "and stop. Keep the task in In Progress: a mockup isn't moved to review and gets no review round and no pull request. " +
  "The user answers in this session, for as many rounds as they like. Once they pick, clear the request " +
  "(request_attention with clear: true), mark the step done, save what was decided in the plan context, add the build " +
  "steps with add_steps (with a Screen capture step when it changes what the user sees), start a clean branch from the task's target branch, so that none of the mockup's files reach " +
  "the pull request, and build it in this same session. Move the task to review once, with the code.";

/** Added for a session Sail started, which is told that it can't ask the user anything. */
export const MOCKUP_FIRST_UNATTENDED =
  "The step for the user's pick is one of those stops: they are notified, open this session later and answer in it, and " +
  "you go on here.";

/** The same for a subagent, which can't ask the user: its orchestrator does. */
export const MOCKUP_FIRST_SUBAGENT =
  "This task is set to Mockup first: the user picks a version of a mockup before anything is built. Unless the plan shows " +
  `the pick is made, make only the mockup and publish it as a page they can open. At the step "${PICK_STEP}" mark the step ` +
  "blocked with a note that has the link, leave the task in In Progress (no review round and no pull request for a mockup), " +
  "then stop and report the link back: the orchestrator gets the user's pick. Told what they picked, mark the step done, " +
  "save what was decided in the plan context, add the build steps with add_steps (with a Screen capture step when it changes what the user sees) and build it on a clean branch from the " +
  "task's target branch, without the mockup's files.";

/**
 * Whether a Mockup first task is stopped at the step for the user's pick, which only they can end: nothing is stalled, and
 * no agent is to be sent to it.
 */
export const waitsForPick = (
  task: Pick<TaskSummary, "status"> & Partial<Pick<TaskSummary, "mockupFirst" | "currentStep">>,
): boolean =>
  !!task.mockupFirst &&
  task.status === "in_progress" &&
  task.currentStep?.status === "blocked" &&
  isPickTitle(task.currentStep.title);

/** How to plan a task by when it checks with the user, who is there and is written as "me"; null for the default. */
export function checkPlanLine(task: CheckFields): string | null {
  const choice = checkChoice(task);
  if (choice === "mockup_first") {
    return (
      "This task is set to Mockup first, so don't get my pick now: the task does. Give the plan a Mockup phase whose last " +
      `step is "${PICK_STEP}", and only outline the build in the plan context: its steps, a Screen capture step among them, are added after the pick. ` +
      "Suggest the model tier for the build, as the same session does both."
    );
  }
  if (choice === "never") {
    return "This task never checks with me: settle everything now, as no step may wait for me.";
  }
  return null;
}
