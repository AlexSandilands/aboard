import { checkChoice, isUnapproved, mergesUnasked, type TaskSummary } from "@repo/contracts";
import { automationEligible } from "./bulkMenu.logic";

// What the Sail icon on a task card says (CardAutomation.tsx): whether Sail starts the task, and whether its pull request
// merges without the user.

type Fields = Pick<TaskSummary, "status" | "sail"> &
  Partial<Pick<TaskSummary, "gate">> &
  Parameters<typeof mergesUnasked>[0] &
  Parameters<typeof checkChoice>[0];

export interface CardAutomationState {
  /** Sail is on for the task. */
  starts: boolean;
  /** Its pull request merges without the user: into its epic's branch, or because it never checks with them. */
  merges: boolean;
}

export const cardAutomation = (task: Fields): CardAutomationState => ({
  starts: task.sail === true,
  merges: mergesUnasked(task) !== null,
});

/** Whether the card has the icon: not once the task is over, nor where neither setting applies. */
export const showsCardAutomation = (task: TaskSummary): boolean => automationEligible(task) && task.status !== "done";

function startWords(task: Fields): string {
  const on = task.sail === true;
  if (on && isUnapproved(task)) return "Sail waits for your approval";
  if (task.status === "planned") return on ? "Sail starts it" : "Sail doesn't start it";
  if (task.status === "backlog") return on ? "Sail starts it once planned" : "Sail doesn't start it";
  // Past Planned there is nothing left to start.
  return on ? "Sail on" : "Sail off";
}

function mergeWords(task: Fields): string {
  const intoEpic = mergesUnasked(task) === "epic";
  switch (checkChoice(task)) {
    case "never":
      return "Merges by itself";
    case "with_epic":
      return "Merges into the epic's branch by itself";
    case "mockup_first":
      return intoEpic ? "Mockup first, then merges into the epic's branch by itself" : "Mockup first";
    case "before_merge":
      return "You merge it";
  }
}

/** Both settings in words, for the tooltip and screen readers. */
export const cardAutomationText = (task: Fields): string => `${startWords(task)} · ${mergeWords(task)}`;
