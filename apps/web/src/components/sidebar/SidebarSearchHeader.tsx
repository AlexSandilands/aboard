// Layout adapted from T3 Code (SidebarThreadHeader.tsx), MIT — see NOTICE.
import type { Project } from "@repo/contracts";
import { FolderPlusIcon, ListFilterIcon, SearchIcon, SquarePenIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { ProjectScopeCombobox } from "~/components/project/ProjectScopeCombobox";
import { useApplyProjectOrder } from "~/components/project/useApplyProjectOrder";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Button } from "~/components/ui/button";
import { SidebarInput } from "~/components/ui/sidebar";
import { usePalette } from "~/state/ui";
import { useShortcutLabel } from "~/components/layout/useKeybindings";
import {
  useBoardFilters,
  useProjectFilter,
  useSetBoardFilters,
  useSetProjectScope,
} from "~/components/board/boardNavigation";
import { SidebarHeaderIconButton } from "./SidebarHeaderIconButton";

/** Search field plus the segmented project-filter / add-project / new-task buttons. */
export function SidebarSearchHeader({ projects }: { projects: ReadonlyArray<Project> }) {
  const [search, setSearch] = useSearchText();
  const newTaskShortcut = useShortcutLabel("idea.new");
  const searchFieldRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const projectFilter = useProjectFilter();

  return (
    <div className="flex items-center gap-1">
      <div
        ref={searchFieldRef}
        className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground focus-within:bg-sidebar-row-hover hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
      >
        <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
        <SidebarInput
          ref={searchInputRef}
          nativeInput
          type="search"
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && search) {
              event.preventDefault();
              setSearch("");
            }
          }}
          placeholder="Search"
          aria-label="Search tasks by title, #number, ticket key or label"
          className="min-w-0 flex-1"
        />
        {search ? (
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            className="shrink-0"
            aria-label="Clear search"
            onClick={() => {
              setSearch("");
              searchInputRef.current?.focus();
            }}
          >
            <XIcon className="size-3" />
          </Button>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center">
        {projects.length > 0 ? (
          <>
            <SidebarProjectFilter projects={projects} selectedIds={projectFilter} anchorRef={searchFieldRef} />
            <EditingControls hideWhenArchived>
              <SidebarHeaderIconButton
                label="Add project"
                onClick={() => usePalette.getState().openPalette({ kind: "add-project" })}
              >
                <FolderPlusIcon />
              </SidebarHeaderIconButton>
            </EditingControls>
          </>
        ) : null}
        <EditingControls hideWhenArchived>
          <SidebarHeaderIconButton
            label="New task"
            tooltip={newTaskShortcut ? `New task (${newTaskShortcut})` : "New task"}
            onClick={() =>
              usePalette
                .getState()
                .openPalette({ kind: "new-task", projectId: projectFilter.length === 1 ? projectFilter[0] : undefined })
            }
          >
            <SquarePenIcon />
          </SidebarHeaderIconButton>
        </EditingControls>
      </div>
    </div>
  );
}

/**
 * The board's `?q=` as a text field's value. The field keeps its own text so typing never waits for the URL, and
 * takes the URL's only when it changes for some other reason (a saved view, a reset, Back).
 */
function useSearchText(): [string, (value: string) => void] {
  const text = useBoardFilters().text;
  const setFilters = useSetBoardFilters();
  const [draft, setDraft] = useState(text);
  // What this field has put in the URL and the URL hasn't shown yet, oldest first.
  const sent = useRef<string[]>([]);
  useEffect(() => {
    const at = sent.current.indexOf(text);
    if (at >= 0) {
      sent.current = sent.current.slice(at + 1);
      return;
    }
    sent.current = [];
    setDraft(text);
  }, [text]);
  return [
    draft,
    (value) => {
      setDraft(value);
      sent.current.push(value.trim());
      void setFilters({ text: value.trim() }, { replace: true });
    },
  ];
}

/** The board's project filter: an icon button whose popup lines up under the search field, scoping `?project=`. */
function SidebarProjectFilter({
  projects,
  selectedIds,
  anchorRef,
}: {
  projects: ReadonlyArray<Project>;
  selectedIds: ReadonlyArray<string>;
  anchorRef: RefObject<HTMLDivElement | null>;
}) {
  const setProjectScope = useSetProjectScope();
  const applyProjectOrder = useApplyProjectOrder();
  const selected = projects.filter((p) => selectedIds.includes(p.id));
  const label =
    selected.length === 0
      ? "Filter board by project"
      : `Filter board by projects: ${selected.map((p) => p.title).join(", ")}`;
  return (
    <ProjectScopeCombobox
      projects={projects}
      selectedIds={selectedIds}
      onChange={(ids) => void setProjectScope(ids)}
      onReorder={applyProjectOrder}
      anchor={anchorRef}
      trigger={<SidebarHeaderIconButton label={label} />}
    >
      <ListFilterIcon className="size-4" />
    </ProjectScopeCombobox>
  );
}
