import { defaultHandoffMode, PLAN_DEPTHS, type PlanDepth, type TaskSummary } from "@repo/contracts";

/** The launch dialogs' planning menu: start work, or plan first, by the agent alone or with the user. */
export type PlanChoice = "off" | PlanDepth;

/** Each kind of planning as every menu names it, and what the agent does. */
export const PLAN_DEPTH_TEXT: Record<PlanDepth, { label: string; hint: string }> = {
  quick: {
    label: "Quick plan",
    hint: "The agent decides what it can, saves the plan and stops. It asks only what needs you",
  },
  with_user: { label: "Plan with me", hint: "The agent asks its questions and agrees the plan with you" },
};

export const PLAN_CHOICES: readonly { value: PlanChoice; label: string; hint: string }[] = [
  { value: "off", label: "Off", hint: "The agent starts work" },
  { value: "quick", ...PLAN_DEPTH_TEXT.quick },
  { value: "with_user", ...PLAN_DEPTH_TEXT.with_user },
];

/** The stored kind of planning, or Plan with me when there is none or it is one this version doesn't know. */
export const rememberedPlanDepth = (stored: unknown): PlanDepth =>
  PLAN_DEPTHS.find((depth) => depth === stored) ?? "with_user";

/** What the menu starts at: the kind of planning last used for a task that needs a plan, else off. */
export const initialPlanChoice = (
  task: Parameters<typeof defaultHandoffMode>[0] & Pick<TaskSummary, "status">,
  last: PlanDepth,
): PlanChoice => (defaultHandoffMode(task) === "plan" ? last : "off");

export const isPlanning = (choice: PlanChoice): boolean => choice !== "off";

/** The prompt's mode and depth for a choice. */
export const planPromptMode = (choice: PlanChoice): { mode: "work" | "plan"; planDepth?: PlanDepth } =>
  choice === "off" ? { mode: "work" } : { mode: "plan", planDepth: choice };

/** The prompt after another choice: the new one's, unless the user edited what the dialog wrote. */
export const promptAfterPlanChoice = (
  prompt: string,
  promptFor: (choice: PlanChoice) => string,
  from: PlanChoice,
  to: PlanChoice,
): string => (prompt === promptFor(from) ? promptFor(to) : prompt);
