import type { ImportProject, ImportTask, TaskStatus, TransferMode } from "@repo/contracts";

/** Why a task can't be picked for this mode, or null when it can. */
export function blockedReason(task: ImportTask, mode: TransferMode): string | null {
  if (task.onBoard === "here") return "Already on this board";
  if (mode === "move" && task.movedTo)
    return `Moved to ${task.movedTo.machine} #${task.movedTo.number}: move it from there`;
  // Its machine is that board's to ask: this board can't take the task back from it.
  if (mode === "move" && task.heldBy)
    return `${task.heldBy} holds it there: take it back from ${task.heldBy} on that board first, then move it`;
  if (mode === "move" && task.busy) return "Work was going on it there: copy it, or move it once that's done";
  return null;
}

/** What the list says about a task besides its title. */
export function taskNote(task: ImportTask, projectTitle: string | null): string {
  return [
    projectTitle ?? "Unknown project",
    task.archived ? "archived there" : task.status.replace("_", " "),
    task.onBoard === "archived" ? "replaces the archived copy here" : null,
    task.heldBy ? `held by ${task.heldBy} there` : task.busy ? "busy there" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The backup's projects that the picked tasks come from, each with the project here they go into: the one picked,
 * else the server's match, else null (the user has to pick one).
 */
export function projectTargets(
  projects: readonly ImportProject[],
  tasks: readonly ImportTask[],
  picked: ReadonlySet<string>,
  choices: Readonly<Record<string, string>>,
): Array<{ project: ImportProject; target: string | null }> {
  const used = new Set(tasks.filter((t) => picked.has(t.taskId)).map((t) => t.projectId));
  return projects
    .filter((p) => used.has(p.id))
    .map((project) => ({
      project,
      target: choices[project.id] ?? project.matchId,
    }));
}

/** The project here for each backup project the picked tasks come from, as sent with the import. */
export function projectMap(
  targets: ReadonlyArray<{ project: ImportProject; target: string | null }>,
): Record<string, string> {
  return Object.fromEntries(targets.flatMap(({ project, target }) => (target ? [[project.id, target]] : [])));
}

/** How a matched project was found, for the line under it. */
export function matchNote(project: ImportProject): string {
  switch (project.matchedBy) {
    case "id":
      return "The same project";
    case "remote":
      return `Same repo (${project.remote})`;
    case "name":
      return "Same name";
    default:
      return "No project here matches: pick one";
  }
}

/** What the picker's list shows. "all" in `project` and `status` means no filter; "not_done" is every status but done. */
export type MoveFilters = {
  search: string;
  project: string;
  status: TaskStatus | "all" | "not_done";
  hideUnavailable: boolean;
  hideArchived: boolean;
};

/** Open work only: what's usually worth bringing over. One click shows the rest. */
export const DEFAULT_MOVE_FILTERS: MoveFilters = {
  search: "",
  project: "all",
  status: "not_done",
  hideUnavailable: true,
  hideArchived: true,
};

/** `#12` or `12` matches that number; anything else matches titles holding every word, in any case. */
function matchesSearch(task: ImportTask, search: string): boolean {
  const query = search.trim().toLowerCase();
  if (!query) return true;
  if (/^#?\d+$/.test(query) && Number(query.replace("#", "")) === task.number) return true;
  const title = task.title.toLowerCase();
  return query.split(/\s+/).every((word) => title.includes(word));
}

/** The tasks the filters let through for this mode, newest (highest number) first. */
export function filterOfferedTasks(
  tasks: readonly ImportTask[],
  filters: MoveFilters,
  mode: TransferMode,
): ImportTask[] {
  return tasks
    .filter(
      (task) =>
        matchesSearch(task, filters.search) &&
        (filters.project === "all" || task.projectId === filters.project) &&
        (filters.status === "all" ||
          (filters.status === "not_done" ? task.status !== "done" : task.status === filters.status)) &&
        !(filters.hideArchived && task.archived) &&
        !(filters.hideUnavailable && blockedReason(task, mode) !== null),
    )
    .toSorted((a, b) => b.number - a.number);
}

/** The "Select all shown" checkbox: over the shown tasks that can be picked for this mode. */
export function selectAllState(
  shown: readonly ImportTask[],
  chosen: ReadonlySet<string>,
  mode: TransferMode,
): "all" | "some" | "none" {
  const selectable = shown.filter((t) => !blockedReason(t, mode));
  const picked = selectable.filter((t) => chosen.has(t.taskId)).length;
  if (picked === 0) return "none";
  return picked === selectable.length ? "all" : "some";
}

/** How many picked tasks the filters hide: they stay picked, so the list says so. */
export function hiddenPickCount(shown: readonly ImportTask[], chosen: ReadonlySet<string>): number {
  const visible = new Set(shown.map((t) => t.taskId));
  return [...chosen].filter((id) => !visible.has(id)).length;
}
