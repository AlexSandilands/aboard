import { jumpToLane, useAppliedProjectFilter, useSetProjectScope } from "~/components/board/boardNavigation";
import { useTasksView } from "~/components/list/useTasksView";
import { useSidebar } from "~/components/ui/sidebar";
import { clickProject, jumpToProject, type ProjectClick } from "./projects.logic";

/** The projects of the sidebar, in full or as the rail: which are shown, and what a click or the target button does. */
export function useProjectClick() {
  const scope = useAppliedProjectFilter();
  const setScope = useSetProjectScope();
  const hasLanes = useTasksView() === "board";
  const { isMobile, setOpenMobile } = useSidebar();
  const run = ({ scope: next, jump }: ProjectClick, projectId: string) => {
    if (isMobile) setOpenMobile(false);
    const set = next ? setScope(next) : null;
    if (!jump) return;
    if (set)
      void set.then(
        () => jumpToLane(projectId),
        () => {}, // the navigation was replaced by another
      );
    else jumpToLane(projectId);
  };
  return {
    scope,
    hasLanes,
    onSelect: (projectId: string, event: { ctrlKey: boolean; metaKey: boolean; altKey: boolean }) =>
      run(clickProject(projectId, scope, event, hasLanes), projectId),
    onJump: (projectId: string) => run(jumpToProject(projectId, scope), projectId),
    showAll: () => run({ scope: [], jump: false }, ""),
  };
}
