import type { Project } from "@repo/contracts";
import { ChevronDownIcon, LayersIcon, SearchIcon, XIcon } from "lucide-react";
import { memo, useRef, useState, type ReactNode } from "react";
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
import {
  useBoardFilters,
  useLabelFilter,
  useSetBoardFilters,
  useSetLabelFilter,
  useSetProjectScope,
} from "./boardNavigation";
import { FilterMenu } from "./FilterMenu";
import { useSearchText } from "./useSearchText";

const NO_PROJECTS: ReadonlyArray<Project> = [];
/** What the project menu calls the whole board. No project's id. */
const ALL = "all";

/**
 * The top bar on a phone, over the board and the list alike: which project is shown, the view, and a search that filters
 * what is below it. The search field takes the bar's place while it is used; the search stays on without it, as a chip
 * among the filters under the bar. A new general task and Pause Sail are in the sidebar there (`SidebarPhoneActions`).
 */
export const PhoneHeader = memo(function PhoneHeader({
  scopedProjects,
  inList,
}: {
  scopedProjects: ReadonlyArray<Project>;
  inList: boolean;
}) {
  const searching = useBoardFilters().text !== "";
  const [searchOpen, setSearchOpen] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  // Once the bar is back, or the chip gone.
  const focusButton = () => requestAnimationFrame(() => searchButton.current?.focus());
  if (searchOpen)
    return (
      <>
        <SearchBar
          onClose={() => {
            setSearchOpen(false);
            focusButton();
          }}
        />
        <PhoneFilters inList={inList} />
      </>
    );
  return (
    <>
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
            variant={searching ? "secondary" : "ghost-muted"}
            size="icon"
            aria-label="Search tasks"
            onClick={() => setSearchOpen(true)}
          >
            <SearchIcon />
          </Button>
        </div>
      </header>
      <PhoneFilters
        inList={inList}
        search={searching ? <ActiveSearch onOpen={() => setSearchOpen(true)} onCleared={focusButton} /> : null}
      />
    </>
  );
});

/**
 * The filters that are on, under the top bar, which has no room for them on a phone. `search` is the chip of a search
 * whose field is closed. The epic has a heading of its own in the list.
 */
function PhoneFilters({ inList, search = null }: { inList: boolean; search?: ReactNode }) {
  const filters = useBoardFilters();
  const labels = useLabelFilter();
  const setLabels = useSetLabelFilter();
  const filtered = isNarrowed({ ...filters, text: "", epicId: inList ? null : filters.epicId });
  if (!filtered && !search) return null;
  return (
    <div className="flex shrink-0 items-center gap-2 overflow-x-auto px-4 pb-2 [scrollbar-width:none]">
      {search}
      {filtered ? <FiltersActive /> : null}
      {inList ? null : <ActiveEpicFilter />}
      <ActiveLabelFilters selected={labels} onChange={(next) => void setLabels(next)} />
    </div>
  );
}

/** The search that is on while its field is closed: a tap opens the field again, and the × ends the search. */
function ActiveSearch({ onOpen, onCleared }: { onOpen: () => void; onCleared: () => void }) {
  const { text } = useBoardFilters();
  const setFilters = useSetBoardFilters();
  return (
    <span className="inline-flex h-8 max-w-56 shrink-0 items-center rounded-md border border-primary/30 bg-primary/8 pe-0.5 text-sm text-foreground/80">
      <button
        type="button"
        aria-label={`Change the search “${text}”`}
        onClick={onOpen}
        className="flex h-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md ps-2 pe-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <SearchIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
        <span className="min-w-0 truncate">{text}</span>
      </button>
      <Button
        variant="ghost-muted"
        size="icon-xs"
        aria-label="Clear search"
        onClick={() => {
          void setFilters({ text: "" });
          onCleared();
        }}
      >
        <XIcon />
      </Button>
    </span>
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

/** The search field that takes the bar's place. Done and Enter close it and keep the search; Escape ends the search. */
function SearchBar({ onClose }: { onClose: () => void }) {
  const [text, setText] = useSearchText();
  const input = useRef<HTMLInputElement>(null);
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
          autoFocus
          type="search"
          spellCheck={false}
          enterKeyHint="search"
          value={text}
          onChange={(event) => setText(event.currentTarget.value)}
          onKeyDown={(event) => {
            // The key that takes a suggestion while a word is composed isn't meant for the field.
            if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
            event.preventDefault();
            if (event.key === "Escape" && text) setText("");
            onClose();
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
      <Button variant="ghost" className="shrink-0 px-2 text-primary" onClick={onClose}>
        {text.trim() ? "Done" : "Cancel"}
      </Button>
    </header>
  );
}
