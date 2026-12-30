import { TASK_STATUSES, type TaskStatus, type TaskSummary } from "@repo/contracts";
import { ArrowDownIcon, ArrowUpIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { memo, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";
import { pickedShare } from "~/components/board/boardSelection.logic";
import { PickBox } from "~/components/board/PickBox";
import { NoMatches } from "~/components/filter/FilterResults";
import { cn } from "~/lib/utils";
import { useBoardPick, useListView } from "~/state/ui";
import {
  emptyBecause,
  groupsCount,
  isFolded,
  nextListSort,
  othersUnder,
  tabTotals,
  type ListColumn,
  type ListGroups,
  type ListSort,
  type ListTab,
} from "./list.logic";
import { NothingHere } from "./ListEmpty";
import { StatusTabs } from "./StatusTabs";
import {
  LABELS_CELL,
  LABELS_HIDDEN,
  LIST_COLUMNS,
  NUMBER_CELL,
  NUMBER_HIDDEN,
  PROGRESS_CELL,
  PROGRESS_HIDDEN,
  TaskRow,
  WIDE_CELL,
  WIDE_HIDDEN,
} from "./TaskRow";
import { useKeepFocus } from "./useKeepFocus";
import { useListReveal } from "./useListReveal";

/** The column header's height, which the sections' bars stick under, and a bar's. */
const HEADER_HEIGHT = 34;
const BAR_HEIGHT = 29;

const PANEL_ID = "list-panel";
const panelId = () => PANEL_ID;

/** The list on a computer: a table of the tasks in a section per status, or of one status, under the tabs. */
export function TaskTable({
  groups,
  others,
  narrowed,
  selectedTaskId,
  showProject,
  search,
}: {
  groups: ListGroups;
  /** What a search found outside the chosen projects. */
  others: ReadonlyArray<TaskSummary>;
  narrowed: boolean;
  selectedTaskId: string | null;
  showProject: boolean;
  search: string;
}) {
  const tab = useListView((s) => s.tab);
  const setTab = useListView((s) => s.setTab);
  const folded = useListView((s) => s.folded);
  const setFolded = useListView((s) => s.setFolded);
  const compact = useListView((s) => s.compact);
  const scroller = useRef<HTMLDivElement>(null);
  useKeepFocus(scroller);
  const tabs = useMemo(
    () => [
      { id: "all" as const, label: "All", ...tabTotals(groups, others, "all") },
      ...TASK_STATUSES.map(({ value, label }) => ({ id: value, label, ...tabTotals(groups, others, value) })),
    ],
    [groups, others],
  );
  useListReveal({
    groups,
    others,
    // The other projects' matches have one section, which doesn't fold.
    showing: ({ status, other }) => tab === status || (tab === "all" && (other || !isFolded(folded, status, narrowed))),
    turnTo: ({ status, other }) => {
      if (tab !== "all" && tab !== status) setTab("all");
      if (!other) setFolded(status, false, narrowed);
    },
    scroller: () => scroller.current,
    covered: tab === "all" ? HEADER_HEIGHT + BAR_HEIGHT : HEADER_HEIGHT,
  });
  useStillWhileSorted(scroller, groups, others);
  const pickTab = (next: ListTab) => {
    setTab(next);
    scroller.current?.scrollTo({ top: 0 });
  };

  const row = { selectedTaskId, compact, search };
  const shown = tab === "all" ? TASK_STATUSES.filter((s) => !narrowed || groups[s.value].length > 0) : [];
  const empty = tab === "all" ? shown.length === 0 : groups[tab].length === 0;
  const otherRows = useMemo(() => othersUnder(others, tab), [others, tab]);
  const because = emptyBecause(groups, others, narrowed);
  // Other projects' matches need no word about these ones having none, unless another tab has some.
  const quiet = otherRows.length > 0 && groupsCount(groups) === 0;
  const elsewhere = narrowed ? groupsCount(groups) + others.length - otherRows.length : 0;
  return (
    <>
      <StatusTabs
        tabs={tabs}
        active={tab}
        onPick={pickTab}
        panelId={panelId}
        className="h-10 ps-[calc(var(--workspace-gutter-start)-10px)]"
      />
      <div
        ref={scroller}
        id={PANEL_ID}
        role="tabpanel"
        aria-labelledby={`list-tab-${tab}`}
        data-board-scroll
        className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden bg-background surface-grain bg-local"
      >
        {!empty || quiet ? null : because === "filters" ? (
          <NoMatches />
        ) : (
          <NothingHere elsewhere={elsewhere} onShowAll={() => pickTab("all")} />
        )}
        {empty && otherRows.length === 0 ? null : (
          <div
            role="table"
            aria-label="Tasks"
            className="pb-[calc(env(safe-area-inset-bottom)+--spacing(6))] group-data-picking/area:pb-[calc(env(safe-area-inset-bottom)+--spacing(20))]"
          >
            <ColumnHeader />
            {tab === "all" ? (
              shown.map(({ value, label }) => (
                <Section
                  key={value}
                  status={value}
                  label={label}
                  tasks={groups[value]}
                  folded={isFolded(folded, value, narrowed)}
                  onFold={(next) => setFolded(value, next, narrowed)}
                  showProject={showProject}
                  {...row}
                  selectedTaskId={selectedIn(groups[value], selectedTaskId)}
                />
              ))
            ) : (
              <Rows tasks={groups[tab]} showProject={showProject} {...row} />
            )}
            {otherRows.length > 0 ? (
              <div role="rowgroup" aria-label="In other projects">
                <div role="row" className={BAR}>
                  <SectionBox tasks={otherRows} label="In other projects" />
                  <div role="cell" className={cn("flex items-center gap-2", BAR_START)}>
                    <h2 className="font-semibold">In other projects</h2>
                    <span className="text-muted-foreground tabular-nums">{otherRows.length}</span>
                  </div>
                </div>
                <Rows tasks={otherRows} showProject {...row} />
              </div>
            ) : null}
          </div>
        )}
      </div>
    </>
  );
}

/**
 * Keeps the list where it is scrolled to as its rows change places: when a heading sorts it, and when an update sorts a
 * task elsewhere while it is sorted. The browser holds on to a row in view while others move, which would take the list
 * along to wherever the sort put that row. The price is small: a row that moves in above the view pushes the others down by
 * its own height.
 */
function useStillWhileSorted(
  scroller: RefObject<HTMLElement | null>,
  groups: ListGroups,
  others: ReadonlyArray<TaskSummary>,
) {
  const sort = useListView((s) => s.sort);
  const lastSort = useRef(sort);
  useLayoutEffect(() => {
    const box = scroller.current;
    const resorted = lastSort.current !== sort;
    lastSort.current = sort;
    // In the board's order the browser's hold is welcome: what comes in above then doesn't push the rows down.
    if (!box || (!sort && !resorted)) return;
    box.style.setProperty("overflow-anchor", "none");
    // The first frame lays the rows out in their new order; after it the browser may hold on again.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => box.style.removeProperty("overflow-anchor"));
    });
    return () => {
      cancelAnimationFrame(frame);
      box.style.removeProperty("overflow-anchor");
    };
  }, [scroller, sort, groups, others]);
}

/** The selected task's id where it is one of `tasks`, so opening a task redraws only the sections it leaves and enters. */
const selectedIn = (tasks: ReadonlyArray<TaskSummary>, selectedTaskId: string | null) =>
  tasks.some((task) => task.id === selectedTaskId) ? selectedTaskId : null;

const BAR =
  "sticky top-[34px] z-10 flex h-[29px] items-center border-b border-border/65 bg-[color-mix(in_srgb,var(--muted)_60%,var(--background))] text-[12.5px] whitespace-nowrap";

/** Where a bar's title starts. While tasks are picked it makes room for the section's box, in line with the rows'. */
const BAR_START = "ps-[22px] group-data-picking/area:ps-[50px] group-data-picking/area:@max-[440px]/list:ps-[42px]";

/** Picks all of a section's tasks, a folded one's too, or none of them. Only there while something is picked. */
function SectionBox({ tasks, label }: { tasks: ReadonlyArray<TaskSummary>; label: string }) {
  const share = useBoardPick((s) =>
    s.picked.length === 0 || tasks.length === 0
      ? null
      : pickedShare(
          s.picked,
          tasks.map((t) => t.id),
        ),
  );
  if (share === null) return null;
  return (
    <div role="cell" className="absolute inset-y-0 start-0 z-1 w-[50px] @max-[440px]/list:w-[42px]">
      <PickBox
        share={share}
        label={`Pick all in ${label}`}
        onPick={() =>
          useBoardPick.getState().setPicked(
            tasks.map((t) => t.id),
            share !== "all",
          )
        }
        className="size-full justify-end pe-2.5"
      />
    </div>
  );
}

/** What each column a heading sorts by is called, and where the heading is left out for want of room. */
const COLUMNS: Record<ListColumn, { label: string; cell?: string; hiddenOnly?: string }> = {
  number: { label: "Number", cell: NUMBER_CELL, hiddenOnly: NUMBER_HIDDEN },
  task: { label: "Task" },
  progress: { label: "Progress", cell: PROGRESS_CELL, hiddenOnly: PROGRESS_HIDDEN },
  now: { label: "Now", cell: WIDE_CELL, hiddenOnly: WIDE_HIDDEN },
  labels: { label: "Labels", cell: LABELS_CELL, hiddenOnly: LABELS_HIDDEN },
  pr: { label: "PR", cell: WIDE_CELL, hiddenOnly: WIDE_HIDDEN },
  updated: { label: "Updated", cell: WIDE_CELL, hiddenOnly: WIDE_HIDDEN },
};

const ARIA_SORT = { asc: "ascending", desc: "descending" } as const;

function ColumnHeader() {
  const sort = useListView((s) => s.sort);
  return (
    <div role="rowgroup" className="sticky top-0 z-20 bg-background surface-grain">
      <div
        role="row"
        className={cn(LIST_COLUMNS, "h-[34px] border-b border-border/65 text-xs font-medium text-muted-foreground")}
      >
        <div role="columnheader">
          <span className="sr-only">Status</span>
        </div>
        <SortHeading column="number" sort={sort} />
        <SortHeading column="task" sort={sort}>
          {sort ? <HiddenSort sort={sort} /> : null}
        </SortHeading>
        <SortHeading column="progress" sort={sort} />
        <SortHeading column="now" sort={sort} />
        <SortHeading column="labels" sort={sort} />
        <SortHeading column="pr" sort={sort} />
        <SortHeading column="updated" sort={sort} />
        <div role="columnheader" className={WIDE_CELL}>
          <span className="sr-only">Hand off</span>
        </div>
      </div>
    </div>
  );
}

/** A heading that sorts the list by its column: a click sorts, another reverses, a third gives the board's order back. */
function SortHeading({ column, sort, children }: { column: ListColumn; sort: ListSort | null; children?: ReactNode }) {
  const setSort = useListView((s) => s.setSort);
  const { label, cell } = COLUMNS[column];
  const direction = sort?.column === column ? sort.direction : null;
  // Until it is sorted by, a faint arrow under the pointer says which way a click will.
  const Arrow = (direction ?? nextListSort(null, column)?.direction) === "asc" ? ArrowUpIcon : ArrowDownIcon;
  return (
    <div
      role="columnheader"
      aria-label={label}
      aria-sort={direction ? ARIA_SORT[direction] : undefined}
      className={cn("flex min-w-0 items-center gap-2", cell)}
    >
      <button
        type="button"
        onClick={() => setSort(nextListSort(sort, column))}
        className={cn(
          "group/heading -ms-1 flex h-6 shrink-0 cursor-pointer items-center gap-0.5 rounded-sm px-1 whitespace-nowrap outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          direction && "text-foreground",
        )}
      >
        {column === "number" ? (
          <>
            <span aria-hidden>#</span>
            <span className="sr-only">{label}</span>
          </>
        ) : (
          label
        )}
        <Arrow
          aria-hidden
          className={cn(
            "size-3 shrink-0",
            !direction && "opacity-0 group-hover/heading:opacity-60 group-focus-visible/heading:opacity-60",
          )}
        />
      </button>
      {children}
    </div>
  );
}

/** Says what the list is sorted by where that column has no room, so no heading does. A click ends the sort. */
function HiddenSort({ sort }: { sort: ListSort }) {
  const setSort = useListView((s) => s.setSort);
  const { label, hiddenOnly } = COLUMNS[sort.column];
  if (!hiddenOnly) return null;
  const Arrow = sort.direction === "asc" ? ArrowUpIcon : ArrowDownIcon;
  return (
    <button
      type="button"
      aria-label={`Sorted by ${label}, ${ARIA_SORT[sort.direction]}. Back to the board's order`}
      title={`Sorted by ${label}. Click for the board's order`}
      onClick={() => setSort(null)}
      className={cn(
        "me-2 h-6 min-w-0 cursor-pointer items-center gap-1 rounded-sm bg-secondary px-1.5 text-secondary-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
        hiddenOnly,
      )}
    >
      <span className="truncate">
        {/* The first to go where it is tight: the column's name is what has to be read. */}
        <span className="@max-[460px]/list:hidden">Sorted by </span>
        {label}
      </span>
      <Arrow aria-hidden className="size-3 shrink-0" />
      <XIcon aria-hidden className="size-3 shrink-0 opacity-70" />
    </button>
  );
}

interface RowsProps {
  tasks: ReadonlyArray<TaskSummary>;
  selectedTaskId: string | null;
  compact: boolean;
  showProject: boolean;
  search: string;
}

const Rows = memo(function Rows({ tasks, selectedTaskId, ...row }: RowsProps) {
  return tasks.map((task) => <TaskRow key={task.id} task={task} selected={task.id === selectedTaskId} {...row} />);
});

/** A status's bar, which folds it, and its rows. */
function Section({
  status,
  label,
  folded,
  onFold,
  ...rows
}: RowsProps & { status: TaskStatus; label: string; folded: boolean; onFold: (folded: boolean) => void }) {
  return (
    <div role="rowgroup" aria-label={label} data-list-section={status}>
      <div role="row" className={BAR}>
        <SectionBox tasks={rows.tasks} label={label} />
        <div role="cell" className="flex h-full min-w-0 flex-1">
          <h2 className="flex flex-1">
            <button
              type="button"
              aria-expanded={!folded}
              onClick={() => onFold(!folded)}
              className={cn(
                "flex flex-1 cursor-pointer items-center gap-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                BAR_START,
              )}
            >
              <span className="font-semibold">{label}</span>
              <span className="text-muted-foreground tabular-nums">{rows.tasks.length}</span>
              <ChevronRightIcon
                aria-hidden
                className={cn("size-3.5 text-muted-foreground transition-transform", !folded && "rotate-90")}
              />
            </button>
          </h2>
        </div>
      </div>
      {folded ? null : rows.tasks.length === 0 ? (
        <div role="row" className="flex h-10 items-center border-b border-border/50 ps-[102px] text-sm">
          <span role="cell" className="text-muted-foreground">
            Nothing here
          </span>
        </div>
      ) : (
        <Rows {...rows} />
      )}
    </div>
  );
}
