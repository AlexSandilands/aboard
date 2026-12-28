import { checkChoice, isUnapproved, mergesUnasked, type TaskSummary } from "@repo/contracts";
import { gateNotice } from "~/components/sail/gate.logic";
import { cn } from "~/lib/utils";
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

/** The last of the icon's steps, after grey and the accent colour: Sail starts the task and it merges by itself. */
export const boosterLit = ({ starts, merges }: CardAutomationState): boolean => starts && merges;

/** Fades the drawing as a whole: a see-through colour would show where its lines cross. */
const FAINT = "[&>svg]:opacity-60 hover:[&>svg]:opacity-100 data-popup-open:[&>svg]:opacity-100";

/** The accent once Sail starts the task, with orange fire when the booster is lit. Else faint, and with neither setting
 * only there on a card you point at. */
export function automationTone(state: CardAutomationState): string {
  if (state.starts) {
    return cn("text-primary hover:text-primary", boosterLit(state) && "[--sail-fire:var(--color-orange-500)]");
  }
  if (state.merges) return FAINT;
  return cn(
    FAINT,
    "opacity-0 group-hover/card:opacity-100 group-focus-visible/card:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100",
    "[@media(hover:none)]:opacity-100",
  );
}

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

/** Whether only the merge waits for the user's approval: with Sail on, the words for the start say it already. */
const mergeWaits = (task: Fields): boolean => task.sail !== true && isUnapproved(task) && mergesUnasked(task) !== null;

/** Both settings in words, for the tooltip and screen readers. */
export const cardAutomationText = (task: Fields): string =>
  `${startWords(task)} · ${mergeWords(task)}${mergeWaits(task) ? " once you approve it" : ""}`;

/** Why a task Sail is on for doesn't start, or one that merges by itself doesn't merge; null when neither waits. */
export function approvalHint(task: TaskSummary): string | null {
  if (mergeWaits(task)) return "It doesn't merge until you approve it. Turn this on to approve the task as it is now.";
  const gate = task.sail === true && isUnapproved(task) ? gateNotice(task) : null;
  if (!gate) return null;
  // The task panel says who added or changed it.
  return gate.needed
    ? "It waits for your approval. Turn this off and on again to approve the task as it is now."
    : gate.go;
}
