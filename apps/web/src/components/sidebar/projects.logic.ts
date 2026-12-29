import type { AttentionReason, TaskSummary } from "@repo/contracts";
import { isPickClick } from "~/components/board/boardSelection.logic";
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

/**
 * A click shows that project alone, and every project again when it already is. Ctrl/⌘+click adds or removes it.
 * Alt+click jumps to its lane, where there are lanes (`hasLanes`: the board, not the list).
 */
export function clickProject(
  projectId: string,
  scope: ReadonlyArray<string>,
  event: { ctrlKey: boolean; metaKey: boolean; altKey: boolean },
  hasLanes: boolean,
): ProjectClick {
  if (event.altKey && hasLanes) return jumpToProject(projectId, scope);
  if (isPickClick(event)) {
    const rest = scope.filter((id) => id !== projectId);
    return { scope: rest.length < scope.length ? rest : [...scope, projectId], jump: false };
  }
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
