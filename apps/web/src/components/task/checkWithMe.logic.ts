import { CHECK_CHOICES, type CheckChoice } from "@repo/contracts";

/** Whether a new task's choice is explained under it: only one that merges the task without the user. */
export const explainsNewTaskCheck = (choice: CheckChoice): boolean => choice === "never" || choice === "with_epic";

/** What a task's choice means, under the setting. Null for the default, whose name says it; the list explains each one. */
export const checkDetail = (choice: CheckChoice): string | null =>
  choice === "before_merge" ? null : CHECK_CHOICES[choice].hint;
