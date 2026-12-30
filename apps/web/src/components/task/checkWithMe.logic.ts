import type { CheckChoice } from "@repo/contracts";

/** Whether a new task's choice is explained under it: only one that merges the task without the user. */
export const explainsNewTaskCheck = (choice: CheckChoice): boolean => choice === "never" || choice === "with_epic";
