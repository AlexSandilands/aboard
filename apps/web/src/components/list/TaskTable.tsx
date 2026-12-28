import { TASK_STATUSES, type TaskStatus, type TaskSummary } from "@repo/contracts";
import { ChevronRightIcon } from "lucide-react";
import { memo, useMemo, useRef } from "react";
import { cn } from "~/lib/utils";
import { useListView } from "~/state/ui";
import {
  attentionDot,
  emptyBecause,
  flattenGroups,
  groupsCount,
  isFolded,
  othersUnder,
  type ListGroups,
  type ListTab,
} from "./list.logic";
import { ListEmpty, NothingHere } from "./ListEmpty";
import { StatusTabs } from "./StatusTabs";
import { LABELS_CELL, LIST_COLUMNS, NUMBER_CELL, PROGRESS_CELL, TaskRow, WIDE_CELL } from "./TaskRow";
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
      { id: "all" as const, label: "All", count: groupsCount(groups), dot: attentionDot(flattenGroups(groups)) },
      ...TASK_STATUSES.map(({ value, label }) => ({
        id: value,
        label,
        count: groups[value].length,
        dot: attentionDot(groups[value]),
      })),
    ],
    [groups],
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
          <ListEmpty />
        ) : (
          <NothingHere elsewhere={elsewhere} onShowAll={() => pickTab("all")} />
        )}
        {empty && otherRows.length === 0 ? null : (
          <div role="table" aria-label="Tasks" className="pb-6">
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
                  <div role="cell" className="flex items-center gap-2 ps-[22px]">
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

/** The selected task's id where it is one of `tasks`, so opening a task redraws only the sections it leaves and enters. */
const selectedIn = (tasks: ReadonlyArray<TaskSummary>, selectedTaskId: string | null) =>
  tasks.some((task) => task.id === selectedTaskId) ? selectedTaskId : null;

const BAR =
  "sticky top-[34px] z-10 flex h-[29px] items-center border-b border-border/65 bg-[color-mix(in_srgb,var(--muted)_60%,var(--background))] text-[12.5px] whitespace-nowrap";

function ColumnHeader() {
  return (
    <div role="rowgroup" className="sticky top-0 z-20 bg-background surface-grain">
      <div
        role="row"
        className={cn(LIST_COLUMNS, "h-[34px] border-b border-border/65 text-xs font-medium text-muted-foreground")}
      >
        <div role="columnheader">
          <span className="sr-only">Status</span>
        </div>
        <div role="columnheader" className={NUMBER_CELL}>
          <span className="sr-only">Number</span>
        </div>
        <div role="columnheader">Task</div>
        <div role="columnheader" className={PROGRESS_CELL}>
          Progress
        </div>
        <div role="columnheader" className={WIDE_CELL}>
          Now
        </div>
        <div role="columnheader" className={LABELS_CELL}>
          Labels
        </div>
        <div role="columnheader" className={WIDE_CELL}>
          PR
        </div>
        <div role="columnheader" className={WIDE_CELL}>
          Updated
        </div>
        <div role="columnheader" className={WIDE_CELL}>
          <span className="sr-only">Hand off</span>
        </div>
      </div>
    </div>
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
        <div role="cell" className="flex h-full min-w-0 flex-1">
          <h2 className="flex flex-1">
            <button
              type="button"
              aria-expanded={!folded}
              onClick={() => onFold(!folded)}
              className="flex flex-1 cursor-pointer items-center gap-2 ps-[22px] outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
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
