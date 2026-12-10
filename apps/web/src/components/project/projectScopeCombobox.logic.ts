/** The value of the menu's "All projects" row, which stands for an empty scope. */
export const ALL_PROJECTS_VALUE = "all";

/**
 * The project ids the scope becomes when the multi-select reports `next` after showing `shown`. While no project is
 * ticked the menu shows only the "All projects" row, so: picking that row when it isn't shown clears the scope, and
 * picking a project while it is shown drops it and ticks just that project.
 */
export function nextProjectScope(shown: ReadonlyArray<string>, next: ReadonlyArray<string>): string[] {
  const pickedAll = next.includes(ALL_PROJECTS_VALUE);
  const wasAll = shown.includes(ALL_PROJECTS_VALUE);
  return pickedAll && !wasAll ? [] : next.filter((value) => value !== ALL_PROJECTS_VALUE);
}

/**
 * The order of every project after dragging the `activeId` row onto the `overId` row of the menu, or null when the
 * drop changes nothing or isn't allowed: onto itself, from or onto the pinned "All projects" row, or while a search
 * narrows the list (the rows shown then aren't the whole order).
 */
export function reorderFromMenuDrop(
  projectIds: ReadonlyArray<string>,
  activeId: string,
  overId: string | null,
  query: string,
): string[] | null {
  if (query.trim() !== "" || overId === null || activeId === overId) return null;
  const from = projectIds.indexOf(activeId);
  const to = projectIds.indexOf(overId);
  if (from < 0 || to < 0) return null;
  const next = [...projectIds];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}
