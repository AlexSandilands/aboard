import { SAVED_VIEW_NAME_MAX, SAVED_VIEWS_MAX, type BoardFilterParams, type SavedView } from "@repo/contracts";
import { isEmptyView, normalizeParams, sameFilters } from "~/components/board/boardFilters.logic";

/** Why a view can't have this name, or null when it can. `ignoreId` is the view being renamed. */
export function viewNameError(views: ReadonlyArray<SavedView>, name: string, ignoreId?: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Give the view a name.";
  if (trimmed.length > SAVED_VIEW_NAME_MAX) return `Keep it to ${SAVED_VIEW_NAME_MAX} characters.`;
  const taken = views.some((v) => v.id !== ignoreId && v.name.toLowerCase() === trimmed.toLowerCase());
  return taken ? "A view with that name already exists." : null;
}

/** Whether another view fits. */
export const canAddView = (views: ReadonlyArray<SavedView>) => views.length < SAVED_VIEWS_MAX;

/** The views with a new one at the end. Its filters are stored normalised, so equal filters are stored equally. */
export function addView(
  views: ReadonlyArray<SavedView>,
  id: string,
  name: string,
  filters: BoardFilterParams,
): SavedView[] {
  return [...views, { id, name: name.trim(), filters: normalizeParams(filters) }];
}

/** The views with one's name and filters changed. */
export function editView(
  views: ReadonlyArray<SavedView>,
  id: string,
  name: string,
  filters: BoardFilterParams,
): SavedView[] {
  return views.map((view) =>
    view.id === id ? { ...view, name: name.trim(), filters: normalizeParams(filters) } : view,
  );
}

export function removeView(views: ReadonlyArray<SavedView>, id: string): SavedView[] {
  return views.filter((view) => view.id !== id);
}

/** The views with one put back at its old place (or the end, when the list is shorter now). A view already there stays. */
export function restoreView(views: ReadonlyArray<SavedView>, view: SavedView, index: number): SavedView[] {
  if (views.some((v) => v.id === view.id)) return [...views];
  const next = [...views];
  next.splice(Math.min(index, next.length), 0, view);
  return next;
}

/**
 * The view whose filters are the board's now, if any. One without projects fits whichever the board shows, so one that
 * names these projects comes before it.
 */
export function activeView(views: ReadonlyArray<SavedView>, params: BoardFilterParams): SavedView | null {
  const anyProjects = { ...params, project: undefined };
  return (
    views.find((view) => view.filters.project && sameFilters(view.filters, params)) ??
    views.find((view) => !view.filters.project && sameFilters(view.filters, anyProjects)) ??
    null
  );
}

/**
 * What a view is saved or edited from: its filters with the projects it could be tied to, and whether it is tied now. A
 * view keeps its own projects, deleted ones too, so a new name changes only the name; any other can be tied to the board's.
 */
export function viewToSave(saved: BoardFilterParams | undefined, board: BoardFilterParams) {
  const filters = saved ?? board;
  return { filters: { ...filters, project: saved?.project || board.project }, tied: Boolean(saved?.project) };
}

/** What saving gives with the choice to tie the view `chosen` or not. */
export function withProjectChoice(filters: BoardFilterParams, chosen: boolean) {
  const free = { ...filters, project: undefined };
  // With no other filter, the projects are all there is to save.
  const must = Boolean(filters.project) && isEmptyView(free);
  const checked = chosen || must;
  const result = checked ? filters : free;
  return { must, checked, filters: result, empty: isEmptyView(result) };
}

/** What the choice to tie a view to these projects is called. None are left when they were all deleted. */
export function onlyForText(projects: ReadonlyArray<string>): string {
  if (projects.length === 0) return "Only for deleted projects";
  return `Only for ${projects.length > 2 ? `these ${projects.length} projects` : projects.join(" and ")}`;
}
