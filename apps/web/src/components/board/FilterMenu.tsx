import { taskLabel, TASK_STATUSES, type Project } from "@repo/contracts";
import { ListFilterIcon } from "lucide-react";
import { useMemo } from "react";
import { LabelChip, useLabelColors } from "~/components/labels/LabelChip";
import { labelCounts, toggleLabel } from "~/components/labels/labels.logic";
import { useTasksView } from "~/components/list/useTasksView";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { activeView, canAddView } from "~/components/views/views.logic";
import { useIsMobile } from "~/hooks/useMediaQuery";
import { useBoard } from "~/state/queries";
import { useDialogs, useListView } from "~/state/ui";
import { useSavedViews } from "~/state/views";
import {
  activeFilterCount,
  isEmptyView,
  SAIL_CHOICES,
  TIER_CHOICES,
  toggleChoice,
  type SailChoice,
  type TierChoice,
} from "./boardFilters.logic";
import {
  useApplyFilterParams,
  useBoardFilterParams,
  useBoardFilters,
  useEpicFilter,
  useLabelFilter,
  useResetFilters,
  useSetBoardFilters,
  useSetEpicFilter,
  useSetLabelFilter,
} from "./boardNavigation";

/** The top bar's Filter button and its menu: what is shown, on the board and in the list alike, and the saved views. */
export function FilterMenu({ scopedProjects }: { scopedProjects: ReadonlyArray<Project> }) {
  const filters = useBoardFilters();
  const setFilters = useSetBoardFilters();
  const selectedLabels = useLabelFilter();
  const setLabelFilter = useSetLabelFilter();
  const filtered = activeFilterCount(filters) > 0;
  const scopedProjectIds = useMemo(() => scopedProjects.map((p) => p.id), [scopedProjects]);
  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button variant={filtered ? "secondary" : "ghost-muted"} size="icon-sm" aria-label="Filter board" />
              }
            />
          }
        >
          <ListFilterIcon />
        </TooltipTrigger>
        <TooltipPopup>Filter</TooltipPopup>
      </Tooltip>
      <MenuPopup align="end">
        <MenuGroup>
          <MenuGroupLabel>Show</MenuGroupLabel>
          <MenuCheckboxItem
            checked={filters.inProgress}
            onCheckedChange={(inProgress) => void setFilters({ inProgress })}
          >
            In progress, all projects
          </MenuCheckboxItem>
          <MenuCheckboxItem checked={filters.attention} onCheckedChange={(attention) => void setFilters({ attention })}>
            Needs attention only
          </MenuCheckboxItem>
          <MenuCheckboxItem checked={filters.approval} onCheckedChange={(approval) => void setFilters({ approval })}>
            Needs approval
          </MenuCheckboxItem>
          <MenuCheckboxItem checked={filters.hasPr} onCheckedChange={(hasPr) => void setFilters({ hasPr })}>
            Has PR
          </MenuCheckboxItem>
          <MenuCheckboxItem checked={filters.blocked} onCheckedChange={(blocked) => void setFilters({ blocked })}>
            Blocked
          </MenuCheckboxItem>
          <MenuCheckboxItem checked={filters.priority} onCheckedChange={(priority) => void setFilters({ priority })}>
            Priority
          </MenuCheckboxItem>
          <MenuCheckboxItem checked={filters.archived} onCheckedChange={(archived) => void setFilters({ archived })}>
            Show archived
          </MenuCheckboxItem>
        </MenuGroup>
        <MenuSeparator />
        <TasksAsGroup />
        <StatusFilterMenu />
        <TierFilterMenu />
        <SailFilterMenu />
        <EpicFilterMenu />
        <LabelFilterGroup
          scopedProjectIds={scopedProjectIds}
          selected={selectedLabels}
          onChange={(labels) => void setLabelFilter(labels)}
        />
        <ViewsMenuGroup />
      </MenuPopup>
    </Menu>
  );
}

/** On a phone's list, whether its tasks are cards or rows. A computer has a button for its row height. */
function TasksAsGroup() {
  const compact = useListView((s) => s.compact);
  const setCompact = useListView((s) => s.setCompact);
  const inList = useTasksView() === "list";
  if (!useIsMobile() || !inList) return null;
  return (
    <>
      <MenuGroup>
        <MenuGroupLabel>Show tasks as</MenuGroupLabel>
        <MenuRadioGroup
          value={compact ? "rows" : "cards"}
          onValueChange={(value: unknown) => setCompact(value === "rows")}
        >
          <MenuRadioItem value="cards">Cards</MenuRadioItem>
          <MenuRadioItem value="rows">Compact rows</MenuRadioItem>
        </MenuRadioGroup>
      </MenuGroup>
      <MenuSeparator />
    </>
  );
}

/** A submenu of checkboxes for one list filter (status, tier, Sail flag), with how many are chosen. */
function ChoiceFilterMenu<T extends string>({
  title,
  choices,
  chosen,
  onChange,
}: {
  title: string;
  choices: ReadonlyArray<{ value: T; label: string }>;
  chosen: ReadonlyArray<T>;
  onChange: (chosen: T[]) => void;
}) {
  const values = choices.map((choice) => choice.value);
  return (
    <MenuSub>
      <MenuSubTrigger>
        {title}
        {chosen.length ? (
          <span className="ms-auto pe-1 text-xs tabular-nums text-muted-foreground">{chosen.length}</span>
        ) : null}
      </MenuSubTrigger>
      <MenuSubPopup>
        <MenuGroup>
          {choices.map(({ value, label }) => (
            <MenuCheckboxItem
              key={value}
              checked={chosen.includes(value)}
              closeOnClick={false}
              onCheckedChange={() => onChange(toggleChoice(chosen, value, values))}
            >
              {label}
            </MenuCheckboxItem>
          ))}
          {chosen.length ? <MenuItem onClick={() => onChange([])}>Clear {title.toLowerCase()}</MenuItem> : null}
        </MenuGroup>
      </MenuSubPopup>
    </MenuSub>
  );
}

function StatusFilterMenu() {
  const { statuses } = useBoardFilters();
  const setFilters = useSetBoardFilters();
  return (
    <ChoiceFilterMenu
      title="Status"
      choices={TASK_STATUSES}
      chosen={statuses}
      onChange={(next) => void setFilters({ statuses: next })}
    />
  );
}

function TierFilterMenu() {
  const { tiers } = useBoardFilters();
  const setFilters = useSetBoardFilters();
  return (
    <ChoiceFilterMenu<TierChoice>
      title="Model tier"
      choices={TIER_CHOICES}
      chosen={tiers}
      onChange={(next) => void setFilters({ tiers: next })}
    />
  );
}

function SailFilterMenu() {
  const { sail } = useBoardFilters();
  const setFilters = useSetBoardFilters();
  return (
    <ChoiceFilterMenu<SailChoice>
      title="Sail flag"
      choices={SAIL_CHOICES}
      chosen={sail}
      onChange={(next) => void setFilters({ sail: next })}
    />
  );
}

/** Which epic's band to show: one at a time, as `?epic=` always was. */
function EpicFilterMenu() {
  const tasks = useBoard().data?.tasks;
  const epicId = useEpicFilter();
  const setEpicFilter = useSetEpicFilter();
  const epics = useMemo(() => (tasks ?? []).filter((t) => t.kind === "epic"), [tasks]);
  if (epics.length === 0) return null;
  return (
    <MenuSub>
      <MenuSubTrigger>Epic</MenuSubTrigger>
      <MenuSubPopup>
        <MenuRadioGroup value={epicId ?? ""} onValueChange={(value) => void setEpicFilter(value || null)}>
          <MenuRadioItem value="">Any epic</MenuRadioItem>
          {epics.map((epic) => (
            <MenuRadioItem key={epic.id} value={epic.id}>
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="shrink-0 tabular-nums text-muted-foreground">{taskLabel(epic)}</span>
                <span className="max-w-64 min-w-0 truncate">{epic.title}</span>
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
}

/** Switch to a saved view, save the current filters as one, or reset them. */
function ViewsMenuGroup() {
  const views = useSavedViews();
  const params = useBoardFilterParams();
  const filters = useBoardFilters();
  const apply = useApplyFilterParams();
  const reset = useResetFilters();
  const active = activeView(views, params);
  return (
    <>
      <MenuSeparator />
      {views.length > 0 ? (
        <MenuSub>
          <MenuSubTrigger>Views</MenuSubTrigger>
          <MenuSubPopup>
            <MenuRadioGroup
              value={active?.id ?? ""}
              onValueChange={(id) => {
                const view = views.find((v) => v.id === id);
                if (view) void apply(view.filters);
              }}
            >
              {views.map((view) => (
                <MenuRadioItem key={view.id} value={view.id}>
                  {view.name}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuSubPopup>
        </MenuSub>
      ) : null}
      <MenuItem
        disabled={isEmptyView(params) || !canAddView(views)}
        onClick={() => useDialogs.getState().openViewDialog({ kind: "save" })}
      >
        Save view…
      </MenuItem>
      {activeFilterCount(filters) > 0 ? <MenuItem onClick={() => void reset()}>Reset filters</MenuItem> : null}
    </>
  );
}

/** The filter menu's label checkboxes, with how many cards in scope carry each. Selected labels stay listed. */
function LabelFilterGroup({
  scopedProjectIds,
  selected,
  onChange,
}: {
  scopedProjectIds: ReadonlyArray<string>;
  selected: ReadonlyArray<string>;
  onChange: (labels: string[]) => void;
}) {
  const tasks = useBoard().data?.tasks;
  const colors = useLabelColors();
  const counts = useMemo(() => {
    const inScope = (tasks ?? []).filter(
      (task) => scopedProjectIds.length === 0 || scopedProjectIds.includes(task.projectId),
    );
    const list = labelCounts(inScope);
    for (const label of selected) if (!list.some((l) => l.name === label)) list.push({ name: label, count: 0 });
    return list;
  }, [tasks, scopedProjectIds, selected]);
  if (counts.length === 0) return null;
  return (
    <>
      <MenuSeparator />
      <MenuGroup>
        <MenuGroupLabel>Labels (any)</MenuGroupLabel>
        {counts.map(({ name, count }) => (
          <MenuCheckboxItem
            key={name}
            checked={selected.includes(name)}
            closeOnClick={false}
            onCheckedChange={() => onChange(toggleLabel(selected, name))}
          >
            <span className="flex w-full min-w-0 items-center gap-2">
              <LabelChip label={name} colors={colors} />
              <span className="ms-auto text-xs tabular-nums text-muted-foreground">{count}</span>
            </span>
          </MenuCheckboxItem>
        ))}
        {selected.length ? <MenuItem onClick={() => onChange([])}>Clear labels</MenuItem> : null}
      </MenuGroup>
    </>
  );
}
