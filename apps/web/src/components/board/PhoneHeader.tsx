import type { Project } from "@repo/contracts";
import { ChevronDownIcon, LayersIcon } from "lucide-react";
import { memo } from "react";
import { BoardDot } from "~/components/boards/BoardDot";
import { BoardMenuItems, useSwitcherBoards } from "~/components/boards/BoardSwitcher";
import { PhoneFilter } from "~/components/filter/PhoneFilter";
import { ViewSwitchButton } from "~/components/list/ViewSwitch";
import { NotificationsBell } from "~/components/notifications/NotificationsBell";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { SidebarTrigger } from "~/components/ui/sidebar";
import { useBoardProjects } from "~/state/queries";
import { useSetProjectScope } from "./boardNavigation";

const NO_PROJECTS: ReadonlyArray<Project> = [];
/** What the project menu calls the whole board. No project's id. */
const ALL = "all";

/**
 * The top bar on a phone, over the board and the list alike: which project is shown, the view, and the filters, which
 * open over the whole screen. New task and Pause Sail are in the sidebar there (`SidebarPhoneActions`).
 */
export const PhoneHeader = memo(function PhoneHeader({
  scopedProjects,
  inList,
}: {
  scopedProjects: ReadonlyArray<Project>;
  inList: boolean;
}) {
  return (
    <PhoneFilter inList={inList}>
      {(filterButton) => (
        <header className="drag-region flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-0.5 ps-[max(0.375rem,var(--workspace-native-controls-lead))] pe-1.5 wco:pe-(--workspace-native-controls-inset)">
          <SidebarTrigger data-vt-left variant="ghost-muted" size="icon" aria-label="Toggle sidebar" />
          <h1 data-vt-left className="flex min-w-0 flex-1">
            <ProjectButton scopedProjects={scopedProjects} />
          </h1>
          <div data-vt-move className="flex shrink-0 items-center">
            <ViewSwitchButton />
            <NotificationsBell />
            {filterButton}
          </div>
        </header>
      )}
    </PhoneFilter>
  );
});

/** Which project is shown, and a menu to go to another, to all of them, or to another board. */
function ProjectButton({ scopedProjects }: { scopedProjects: ReadonlyArray<Project> }) {
  const projects = useBoardProjects() ?? NO_PROJECTS;
  const setProjectScope = useSetProjectScope();
  const boards = useSwitcherBoards();
  const only = scopedProjects.length === 1 ? scopedProjects[0] : projects.length === 1 ? projects[0] : undefined;
  const all = scopedProjects.length === 0;
  const name = only?.title ?? (all ? "All projects" : `${scopedProjects.length} projects`);
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            variant="ghost"
            aria-label={`Project: ${name}. Show another`}
            className="min-w-0 shrink gap-1.5 px-1.5 text-base font-semibold"
          />
        }
      >
        {boards ? <BoardDot color={boards.open.color} /> : null}
        {only ? (
          <ProjectFavicon title={only.title} icon={only.icon} className="size-4.5 shrink-0" />
        ) : (
          <LayersIcon className="size-4.5" />
        )}
        <span className="min-w-0 truncate">{name}</span>
        <ChevronDownIcon className="size-4!" />
      </MenuTrigger>
      <MenuPopup align="start" className="w-72">
        {projects.length > 0 ? (
          <MenuGroup>
            <MenuGroupLabel>Projects</MenuGroupLabel>
            <MenuRadioGroup
              value={only && projects.length > 1 ? only.id : all ? ALL : ""}
              onValueChange={(id: string) => void setProjectScope(id === ALL ? [] : [id])}
            >
              <MenuRadioItem value={ALL} closeOnClick className="min-h-10">
                All projects
              </MenuRadioItem>
              {projects.map((project) => (
                <MenuRadioItem key={project.id} value={project.id} closeOnClick className="min-h-10">
                  <span className="flex min-w-0 items-center gap-2">
                    <ProjectFavicon title={project.title} icon={project.icon} className="size-4.5 shrink-0" />
                    <span className="min-w-0 truncate">{project.title}</span>
                  </span>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuGroup>
        ) : null}
        {boards ? (
          <>
            {projects.length > 0 ? <MenuSeparator /> : null}
            <BoardMenuItems />
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
