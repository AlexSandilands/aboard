// Adapted from T3 Code (the project scope combobox in Sidebar.tsx), MIT — see NOTICE.
import type { Project } from "@repo/contracts";
import { CheckIcon, FolderIcon } from "lucide-react";
import { useMemo, useRef, type ReactElement, type ReactNode } from "react";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "~/components/ui/combobox";
import { ALL_PROJECTS_VALUE, nextProjectScope } from "./projectScopeCombobox.logic";

interface ScopeItem {
  value: string;
  label: string;
}

const ALL_PROJECTS: ScopeItem = { value: ALL_PROJECTS_VALUE, label: "All projects" };

/**
 * The Stats window's multi-select over the projects, with search and favicons. Nothing ticked is the whole board, which
 * the "All projects" row stands for.
 */
export function ProjectScopeCombobox({
  projects,
  selectedIds,
  onChange,
  trigger,
  children,
}: {
  projects: ReadonlyArray<Project>;
  selectedIds: ReadonlyArray<string>;
  /** The ids ticked now; empty for the whole board. */
  onChange: (ids: string[]) => void;
  /** The element the trigger renders as (a button), given the trigger's props. */
  trigger: ReactElement;
  /** What the trigger shows. */
  children: ReactNode;
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const items = useMemo<ScopeItem[]>(
    () => [ALL_PROJECTS, ...projects.map((p) => ({ value: p.id, label: p.title }))],
    [projects],
  );
  const anySelected = projects.some((p) => selectedIds.includes(p.id));
  // "All projects" counts as the selected row while no project is.
  const value = useMemo(
    () => (anySelected ? items.filter((item) => selectedIds.includes(item.value)) : [ALL_PROJECTS]),
    [items, selectedIds, anySelected],
  );

  return (
    <Combobox
      multiple
      items={items}
      autoHighlight
      itemToStringLabel={(item: ScopeItem) => item.label}
      isItemEqualToValue={(a: ScopeItem, b: ScopeItem) => a.value === b.value}
      value={value}
      onValueChange={(next: ScopeItem[]) =>
        onChange(
          nextProjectScope(
            value.map((item) => item.value),
            next.map((item) => item.value),
          ),
        )
      }
    >
      <ComboboxTrigger ref={triggerRef} render={trigger}>
        {children}
      </ComboboxTrigger>
      <ComboboxPopup
        align="start"
        anchor={triggerRef}
        className="max-w-[min(18rem,var(--available-width))] overflow-hidden"
      >
        <ComboboxSearchInput aria-label="Search projects" placeholder="Search projects..." />
        <ComboboxEmpty>No matching projects.</ComboboxEmpty>
        <ComboboxList>
          {(item: ScopeItem) => {
            const project = projectById.get(item.value) ?? null;
            const ticked = value.some((v) => v.value === item.value);
            return (
              <ComboboxItem key={item.value} hideIndicator value={item}>
                {/* A plain tick in a fixed slot, so the icons and names line up whether or not a row is ticked. */}
                <span
                  aria-hidden="true"
                  className="flex size-4 shrink-0 items-center justify-center text-muted-foreground"
                >
                  {ticked ? <CheckIcon className="size-4" /> : null}
                </span>
                {project ? (
                  <ProjectFavicon title={project.title} icon={project.icon} className="size-4 shrink-0" />
                ) : (
                  <FolderIcon className="size-4 shrink-0" />
                )}
                <span className="min-w-0 flex-1 truncate text-sm">{item.label}</span>
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
