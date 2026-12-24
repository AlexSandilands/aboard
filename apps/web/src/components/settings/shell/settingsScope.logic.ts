// The project the Projects page shows, kept in the URL as `?project=` (after T3 Code's settings scope, MIT, see NOTICE),
// its list, and the project picker inside a section that lists one project's things (its recurring tasks).
import type { SettingsPageId } from "./settingsNav.logic";

/** The pages that show one project's settings: only Projects, which holds what a project sets for itself. */
const SCOPED_PAGES: ReadonlySet<SettingsPageId> = new Set(["projects"]);

export const isScopedPage = (page: SettingsPageId | null | undefined): boolean =>
  page != null && SCOPED_PAGES.has(page);

/** Up to this many projects the scope is a menu; past it, a combobox with a search box. */
export const SCOPE_MENU_MAX = 6;

export const usesScopeSearch = (projectCount: number): boolean => projectCount > SCOPE_MENU_MAX;

/**
 * The project a scope names, or null for All projects. An id that is gone (deleted, or archived) reads as All
 * projects rather than a dead end.
 */
export function scopeProject<P extends { id: string; archivedAt?: string | null }>(
  projects: ReadonlyArray<P> | undefined,
  requested: string | null | undefined,
): P | null {
  if (!requested || !projects) return null;
  return projects.find((p) => p.id === requested && !p.archivedAt) ?? null;
}

/** The project the Projects page shows: the one asked for, else the first, so it never opens empty. */
export function pageProject<P extends { id: string; archivedAt?: string | null }>(
  projects: ReadonlyArray<P>,
  requested: string | null | undefined,
): P | null {
  return scopeProject(projects, requested) ?? projects[0] ?? null;
}

/** The projects the list and the picker offer: live ones, in sidebar order. */
export function scopeProjects<P extends { id: string; position: string; archivedAt?: string | null }>(
  projects: ReadonlyArray<P> | undefined,
): P[] {
  return (projects ?? [])
    .filter((p) => !p.archivedAt)
    .sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
}

/** From here on a project's name is quicker to type than to look for: the Projects page's list gets a filter. */
export const PROJECT_FILTER_FROM = 9;

/** "acme/storefront": a repository's address without GitHub's host, which is nearly everyone's. */
export const shortRepository = (repository: string): string => repository.replace(/^github\.com\//, "");

/** The projects whose name or repository holds the query, ignoring case and surrounding spaces. */
export function filterProjects<P extends { title: string; repository: string | null }>(
  projects: ReadonlyArray<P>,
  query: string,
): P[] {
  const needle = query.trim().toLowerCase();
  return projects.filter((p) => `${p.title} ${p.repository ?? ""}`.toLowerCase().includes(needle));
}

/** The combobox's matches: titles holding the query, ignoring case and surrounding spaces. */
export function filterScopeOptions<O extends { label: string }>(options: ReadonlyArray<O>, query: string): O[] {
  const needle = query.trim().toLowerCase();
  return needle ? options.filter((o) => o.label.toLowerCase().includes(needle)) : [...options];
}

/** The search to keep on a settings navigation so the scope survives it (T3's `retainSettingsScope`). */
export const scopeSearch = (project: string | null | undefined): { project?: string } => (project ? { project } : {});

/** The project settings a project can set over the board's, as the Projects page lists them. */
export type ProjectOverrideField = "planSkill" | "reviewSkill" | "reviewModel";

/** The live projects that set their own value for a field, in sidebar order: a board row's "Overridden in N projects". */
export function overridingProjects<
  P extends { id: string; position: string; archivedAt?: string | null } & Partial<
    Record<ProjectOverrideField, unknown>
  >,
>(projects: ReadonlyArray<P> | undefined, field: ProjectOverrideField): P[] {
  return scopeProjects(projects).filter((p) => p[field] != null);
}
