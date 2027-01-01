import { useAppliedProjectFilter, useSetProjectScope, useShowBoard } from "~/components/board/boardNavigation";
import { jumpToLane } from "~/components/board/jumpToLane";
import { useTasksView } from "~/components/list/useTasksView";
import { useSidebar } from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { pagePath } from "~/lib/boardAddress";
import { useBoard } from "~/state/queries";
import { clickProject, jumpToProject, toggleProject, type ProjectClick } from "./projects.logic";

/** The projects of the sidebar, in full or as the rail: which are shown, and what a click or the target button does. */
export function useProjectClick() {
  const scope = useAppliedProjectFilter();
  const setScope = useSetProjectScope();
  const hasLanes = useTasksView() === "board";
  const { isMobile, setOpenMobile } = useSidebar();
  const showBoard = useShowBoard();
  const titles = useBoard().data?.projects;
  const run = async ({ scope: next, jump }: ProjectClick, projectId: string, stay = false) => {
    if (isMobile && !stay) setOpenMobile(false);
    const offBoard = pagePath() !== "/";
    try {
      if (next) await setScope(next);
      else if (offBoard) await showBoard();
    } catch {
      return; // the navigation was replaced by another
    }
    if (!jump || (await jumpToLane(projectId, offBoard || next !== null))) return;
    const title = titles?.find((p) => p.id === projectId)?.title ?? "That project";
    // Not that nothing matches: its matching tasks may all be in the priority lane.
    toastManager.add({ type: "info", title: `${title} has no lane of its own with these filters.` });
  };
  return {
    scope,
    hasLanes,
    onSelect: (projectId: string, event: { ctrlKey: boolean; metaKey: boolean; altKey: boolean }) =>
      void run(clickProject(projectId, scope, event, hasLanes), projectId),
    onJump: (projectId: string) => void run(jumpToProject(projectId, scope), projectId),
    // The sheet of a phone stays open, as someone adding one project often adds another.
    onToggle: (projectId: string) => void run(toggleProject(projectId, scope), projectId, true),
    showAll: () => void run({ scope: scope.length > 0 ? [] : null, jump: false }, ""),
  };
}
