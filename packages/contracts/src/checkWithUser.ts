import { z } from "zod";
import { taskTarget, type TargetFields } from "./delivery.ts";
import type { PlanDepth } from "./planDepth.ts";
import type { TaskDetail, TaskLink, TaskSummary } from "./schemas.ts";
import { isWebAddress } from "./webAddresses.ts";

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

/** Only that title counts, as build steps speak of picks too ("Build the user's chosen design"). pickStepHint asks for it. */
const isPickTitle = (title: string): boolean =>
  title.trim().replace(/\.$/, "").toLowerCase() === PICK_STEP.toLowerCase();

/** The steps at which the user picks: a plan can have a second one, after the first pick is made. */
const pickSteps = (task: Pick<TaskDetail, "phases">) =>
  task.phases.flatMap((phase) => phase.steps).filter((step) => isPickTitle(step.title));

/** Whether a Mockup first task's plan has the step at which its agent stops for the user's pick. */
export const hasPickStep = (task: Pick<TaskDetail, "phases">): boolean => pickSteps(task).length > 0;

/** Whether the user has picked, as the plan says it: every such step is finished. */
export function pickIsMade(task: Pick<TaskDetail, "phases">): boolean {
  const steps = pickSteps(task);
  return steps.length > 0 && steps.every((step) => step.status === "done" || step.status === "skipped");
}

/** The name of a mockup's link, by which the board knows it (`isMockupLink`). */
export const MOCKUP_LABEL = "Mockup";

/**
 * How a Mockup first task is worked on, for the agent that does. The whole of it is done in one session, with a stop for
 * the pick, and the task stays in In Progress until there is code: moved to Review, the mockup itself would be reviewed.
 */
export const MOCKUP_FIRST_WORK =
  `This task is set to Mockup first: the user picks a version of a mockup before anything is built. Unless the plan shows ` +
  `the pick is made, make only the mockup, publish it as a page they can open from any device, and at the step ` +
  `"${PICK_STEP}" (add it if the plan has none) mark the step blocked with a note, call request_attention with the ` +
  "mockup's full address in the message, which also puts it in the task's links (the board refuses the request while no mockup is there), and stop. Keep the task in In Progress: a mockup isn't moved to review and gets no review round and no pull request. " +
  "The user answers in this session, for as many rounds as they like; a mockup at a new address goes in the next request the same way. Once they pick, clear the request " +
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
  `the pick is made, make only the mockup, publish it as a page they can open and put it in the task's links: link(value: "<its address>", label: "${MOCKUP_LABEL}"). At the step "${PICK_STEP}" mark the step ` +
  "blocked with a note that has the link, leave the task in In Progress (no review round and no pull request for a mockup), " +
  "then stop and report the link back: the orchestrator gets the user's pick. Told what they picked, mark the step done, " +
  "save what was decided in the plan context, add the build steps with add_steps (with a Screen capture step when it changes what the user sees) and build it on a clean branch from the " +
  "task's target branch, without the mockup's files.";

/**
 * Whether a Mockup first task has come to the step for the pick, so that a request for the user's attention asks for it.
 * The step is the current one, or was started or blocked while an agent left an earlier one open. A request made before
 * that is about something else (a login that is missing, say).
 */
export function isAtPick(task: Pick<TaskDetail, "status" | "mockupFirst" | "currentStep" | "phases">): boolean {
  if (!task.mockupFirst || task.status !== "in_progress") return false;
  return pickSteps(task).some(
    (step) => step.status === "in_progress" || step.status === "blocked" || task.currentStep?.id === step.id,
  );
}

/**
 * Whether a link is a mockup: a page on the web whose name says so ("Mockup 2", "Checkout mockup"). A file on the agent's
 * machine is none, as the user can't open it.
 */
export const isMockupLink = (link: Pick<TaskLink, "kind" | "label" | "url">): boolean =>
  link.kind === "url" && isWebAddress(link.url) && /\bmock-?ups?\b/i.test(link.label ?? "");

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
export function checkPlanLine(task: CheckFields, depth: PlanDepth = "with_user"): string | null {
  const choice = checkChoice(task);
  if (choice === "mockup_first") {
    return (
      "This task is set to Mockup first, so don't get my pick now: the task does. Give the plan a Mockup phase whose last " +
      `step is "${PICK_STEP}", and only outline the build in the plan context: its steps, a Screen capture step among them, are added after the pick. ` +
      "Suggest the model tier for the build, as the same session does both."
    );
  }
  if (choice === "never") {
    if (depth === "quick")
      return "This task never checks with me: no step may wait for me, so ask what is really mine to decide before you save the plan.";
    return "This task never checks with me: settle everything now, as no step may wait for me.";
  }
  return null;
}
