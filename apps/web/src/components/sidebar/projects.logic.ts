import type { AttentionReason, Project, TaskSummary } from "@repo/contracts";
import { topAttention } from "~/components/board/board.logic";

/** What a click on a project in the sidebar asks for: a new project scope, a jump to its lane, or both. */
export interface ProjectClick {
  /** The scope to set; null leaves it as it is. Empty is every project. */
  scope: string[] | null;
  jump: boolean;
}

/** Goes to a project's lane. One the scope leaves out joins it first, so there is a lane to go to. */
export function jumpToProject(projectId: string, scope: ReadonlyArray<string>): ProjectClick {
  const hidden = scope.length > 0 && !scope.includes(projectId);
  return { scope: hidden ? [...scope, projectId] : null, jump: true };
}

/** Adds a project to the shown ones, or takes it out. With every project shown, it is then shown alone. */
export function toggleProject(projectId: string, scope: ReadonlyArray<string>): ProjectClick {
  const rest = scope.filter((id) => id !== projectId);
  return { scope: rest.length < scope.length ? rest : [...scope, projectId], jump: false };
}

/**
 * A click shows that project alone, and every project again when it already is. Ctrl/⌘+click adds or removes it.
 * Alt+click jumps to its lane, where there are lanes (`hasLanes`: the board, not the list). `touch` is a tap on an icon
 * of the rail, which adds or removes it too: a finger can't reach the plus in its label without tapping it first.
 */
export function clickProject(
  projectId: string,
  scope: ReadonlyArray<string>,
  event: { ctrlKey: boolean; metaKey: boolean; altKey: boolean; touch?: boolean },
  hasLanes: boolean,
): ProjectClick {
  if (event.altKey && hasLanes) return jumpToProject(projectId, scope);
  if (event.ctrlKey || event.metaKey || event.touch) return toggleProject(projectId, scope);
  const alone = scope.length === 1 && scope[0] === projectId;
  return { scope: alone ? [] : [projectId], jump: false };
}

/** The worst attention any task of a project has, by project id; projects with none are left out. */
export function projectAttention(tasks: ReadonlyArray<TaskSummary>): Map<string, AttentionReason["severity"]> {
  const worst = new Map<string, AttentionReason["severity"]>();
  for (const task of tasks) {
    const severity = topAttention(task.attention)?.severity;
    if (severity && worst.get(task.projectId) !== "error") worst.set(task.projectId, severity);
  }
  return worst;
}

/** The projects the sidebar lists and the ones it keeps under "more", each in lane order. */
export function splitProjects(
  projects: ReadonlyArray<Project>,
  unlisted: ReadonlyArray<string>,
): { listed: Project[]; more: Project[] } {
  const out = new Set(unlisted);
  return { listed: projects.filter((p) => !out.has(p.id)), more: projects.filter((p) => out.has(p.id)) };
}

/** The ids left out once `projectId` is listed or not. Ids of projects that are gone (`projectIds` has the rest) go too. */
export function withListed(
  unlisted: ReadonlyArray<string>,
  projectId: string,
  listed: boolean,
  projectIds: ReadonlyArray<string>,
): string[] {
  const out = new Set(unlisted);
  if (listed) out.delete(projectId);
  else out.add(projectId);
  return projectIds.filter((id) => out.has(id));
}

/**
 * Every project's order after a drag in a list of some of them (`ids`), or null when it changes nothing. The listed ones
 * trade the places they hold among all, and the others stay where they are.
 */
export function reorderAmong(
  allIds: ReadonlyArray<string>,
  ids: ReadonlyArray<string>,
  activeId: string,
  overId: string,
): string[] | null {
  const from = ids.indexOf(activeId);
  const to = ids.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return null;
  const moved = [...ids];
  moved.splice(to, 0, ...moved.splice(from, 1));
  const listed = new Set(ids);
  let next = 0;
  return allIds.map((id) => (listed.has(id) ? moved[next++]! : id));
}
