import type { Project } from "@repo/contracts";
import { ChevronDownIcon, LayersIcon, SearchIcon, XIcon } from "lucide-react";
import { memo, useRef, useState } from "react";
import { BoardDot } from "~/components/boards/BoardDot";
import { BoardMenuItems, useSwitcherBoards } from "~/components/boards/BoardSwitcher";
import { isNarrowed } from "~/components/list/list.logic";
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
import { ActiveEpicFilter, ActiveLabelFilters, FiltersActive } from "./BoardHeader";
import { useBoardFilters, useLabelFilter, useSetLabelFilter, useSetProjectScope } from "./boardNavigation";
import { FilterMenu } from "./FilterMenu";
import { useSearchText } from "./useSearchText";

const NO_PROJECTS: ReadonlyArray<Project> = [];
/** What the project menu calls the whole board. No project's id. */
const ALL = "all";

/**
 * The top bar on a phone, over the board and the list alike: which project is shown, the view, and a search that filters
 * what is below it. A new general task and Pause Sail are in the sidebar there (`SidebarPhoneActions`).
 */
export const PhoneHeader = memo(function PhoneHeader({ scopedProjects }: { scopedProjects: ReadonlyArray<Project> }) {
  const searching = useBoardFilters().text !== "";
  const [searchOpen, setSearchOpen] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  // A search from elsewhere (a saved view, a link) shows its field too, so it can be seen and cleared.
  if (searchOpen || searching)
    return (
      <SearchBar
        focus={searchOpen}
        // One shown for a search from elsewhere stays too once it is used, also while its text is empty.
        onUse={() => setSearchOpen(true)}
        onClose={() => {
          setSearchOpen(false);
          // Once the bar is back.
          requestAnimationFrame(() => searchButton.current?.focus());
        }}
      />
    );
  return (
    <header className="drag-region flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-0.5 ps-[calc(env(safe-area-inset-left)+--spacing(1.5))] pe-[calc(env(safe-area-inset-right)+--spacing(1.5))]">
      <SidebarTrigger data-vt-left variant="ghost-muted" size="icon" aria-label="Toggle sidebar" />
      <h1 data-vt-left className="flex min-w-0 flex-1">
        <ProjectButton scopedProjects={scopedProjects} />
      </h1>
      <div data-vt-move className="flex shrink-0 items-center">
        <ViewSwitchButton />
        <NotificationsBell />
        <FilterMenu scopedProjects={scopedProjects} />
        <Button
          ref={searchButton}
          variant="ghost-muted"
          size="icon"
          aria-label="Search tasks"
          onClick={() => setSearchOpen(true)}
        >
          <SearchIcon />
        </Button>
      </div>
    </header>
  );
});

/**
 * The filters that are on, under the top bar, which has no room for them on a phone. The search shows itself there, and
 * the epic does in the list, which has a heading for it.
 */
export function PhoneFilters({ inList }: { inList: boolean }) {
  const filters = useBoardFilters();
  const labels = useLabelFilter();
  const setLabels = useSetLabelFilter();
  if (!isNarrowed({ ...filters, text: "", epicId: inList ? null : filters.epicId })) return null;
  return (
    <div className="flex shrink-0 items-center gap-2 overflow-x-auto px-4 pb-2 [scrollbar-width:none]">
      <FiltersActive />
      {inList ? null : <ActiveEpicFilter />}
      <ActiveLabelFilters selected={labels} onChange={(next) => void setLabels(next)} />
    </div>
  );
}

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

/** The search field that takes the bar's place. `focus`: opened by hand, so typing starts at once. */
function SearchBar({ focus, onUse, onClose }: { focus: boolean; onUse: () => void; onClose: () => void }) {
  const [text, setText] = useSearchText();
  const input = useRef<HTMLInputElement>(null);
  const cancel = () => {
    if (text) setText("");
    onClose();
  };
  return (
    <header className="drag-region flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1 ps-[calc(env(safe-area-inset-left)+--spacing(3))] pe-[calc(env(safe-area-inset-right)+--spacing(1.5))]">
      <div
        role="search"
        className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-lg border border-input ps-3 pe-1 focus-within:ring-2 focus-within:ring-ring/60"
      >
        <SearchIcon aria-hidden className="size-4.5 shrink-0 text-muted-foreground" />
        <input
          ref={input}
          // oxlint-disable-next-line jsx-a11y/no-autofocus -- the field replaces the button that was just pressed
          autoFocus={focus}
          type="search"
          enterKeyHint="search"
          value={text}
          onFocus={onUse}
          onChange={(event) => setText(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
            if (event.key !== "Escape") return;
            event.preventDefault();
            cancel();
          }}
          placeholder="Search tasks"
          aria-label="Search tasks by title, #number, ticket key or label"
          // 16 px at least: Safari zooms the page into a smaller field.
          className="min-w-0 flex-1 bg-transparent text-[max(1rem,16px)] outline-none placeholder:text-muted-foreground/70 [&::-webkit-search-cancel-button]:hidden"
        />
        {text ? (
          <Button
            variant="ghost-muted"
            size="icon-sm"
            aria-label="Clear search"
            onClick={() => {
              setText("");
              input.current?.focus();
            }}
          >
            <XIcon />
          </Button>
        ) : null}
      </div>
      <Button variant="ghost" className="shrink-0 px-2 text-primary" onClick={cancel}>
        Cancel
      </Button>
    </header>
  );
}
