import { parseTaskNumberRef } from "@repo/contracts";

/** Whether `?task=` names a task by its number (`378`, `E7`, `e7`), as Copy link writes it, rather than by its uuid. */
export function isTaskNumberParam(task: string | undefined): task is string {
  return task !== undefined && parseTaskNumberRef(task).length > 0;
}

/**
 * The board search a `?task=<number>` link stands for, with the task's uuid in place of its number: the board compares
 * `?task=` with uuids (the selected card, the detail's query key, live updates). Null when there is nothing to change,
 * without a promise for anything but a number, so ordinary navigation stays synchronous. A lookup that fails leaves the
 * search alone, and the panel says what is wrong.
 */
export function resolveTaskNumber<S extends { task?: string | undefined }>(
  search: S,
  lookUp: (ref: string) => Promise<{ id: string }>,
): Promise<S | null> | null {
  const { task } = search;
  if (!isTaskNumberParam(task)) return null;
  return lookUp(task).then(
    ({ id }) => ({ ...search, task: id }),
    () => null,
  );
}
