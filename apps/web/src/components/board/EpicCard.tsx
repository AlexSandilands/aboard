import { taskLabel, describeEpicRollup, type TaskSummary } from "@repo/contracts";
import { ChevronRightIcon, GroupIcon } from "lucide-react";
import { memo, useRef, useState } from "react";
import { EpicBranchBadge } from "~/components/task/EpicDelivery";
import { WorkingMark } from "~/components/sessions/WorkingTile";
import { resolutionLabel } from "~/components/task/resolution.logic";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { useBoardContext } from "./BoardContext";
import { isWindowPress } from "./boardSelection.logic";
import { CardContextMenu } from "./CardContextMenu";
import { EpicActions } from "./EpicActions";
import { AgentWorkingText, useEpicWorking } from "./EpicWorking";
import { EpicRollupBar } from "./EpicRollupBar";
import { opensFromHeader, type HeaderClickTarget } from "./epicHeader.logic";
import {
  EPIC_ACCENT_BAR,
  EPIC_ACCENT_CLASS,
  EPIC_FRAME_CLASS,
  EPIC_HEADER_CLASS,
  epicAccentStyle,
} from "./epicStyle.logic";
import { ArchiveButton } from "./TaskCard";

/**
 * A finished epic in the Done column: the band's header as one card, so a run of finished epics doesn't push
 * the rest of Done down. Its tasks are inside, folded until the chevron opens them. It can't be dragged (an
 * epic has no status of its own), and has no Sail button, since a finished epic has nothing to run. Its
 * threads, sessions and start button are the band header's.
 */
export const EpicCard = memo(function EpicCard({
  epic,
  tasks,
  selectedTaskId,
}: {
  epic: TaskSummary;
  /** The epic's tasks, shown when the card is open. */
  tasks: ReadonlyArray<TaskSummary>;
  selectedTaskId: string | null;
}) {
  const { openTask } = useBoardContext();
  const rollup = epic.rollup ?? {
    total: 0,
    done: 0,
    byStatus: { backlog: 0, planned: 0, in_progress: 0, review: 0, done: 0 },
  };
  const resolution = resolutionLabel(epic);
  const selected = selectedTaskId === epic.id;
  const hasSelectedTask = tasks.some((task) => task.id === selectedTaskId);
  const [open, setOpen] = useState(hasSelectedTask);
  // Opening a task of the epic (a link, the URL) shows it in the card, but the chevron still folds it after.
  const [hadSelectedTask, setHadSelectedTask] = useState(hasSelectedTask);
  if (hasSelectedTask !== hadSelectedTask) {
    setHadSelectedTask(hasSelectedTask);
    if (hasSelectedTask) setOpen(true);
  }

  const header = useRef<HTMLDivElement>(null);
  const { working, mark } = useEpicWorking(header, epic, open ? [] : tasks);

  return (
    <section
      aria-label={`Epic ${taskLabel(epic)} ${epic.title}`}
      data-epic-card={epic.id}
      style={EPIC_ACCENT_BAR ? epicAccentStyle(epic.title) : undefined}
      className={cn(
        "w-full",
        EPIC_FRAME_CLASS,
        EPIC_ACCENT_BAR && EPIC_ACCENT_CLASS,
        selected && "border-primary/50 ring-1 ring-primary/30",
        epic.archivedAt && "dim-60",
      )}
    >
      <CardContextMenu task={epic}>
        {/* The whole header opens the epic, for the pointer; the title button is the keyboard and screen reader way. */}
        {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- a larger pointer target for the title button, which keyboards use */}
        <div
          ref={header}
          // The marker the dependency lines look for: they end on the header, not the whole card with its tasks.
          data-task-card={epic.id}
          className={cn(
            "flex cursor-pointer flex-col gap-0.5 py-1 ps-1 pe-2",
            EPIC_HEADER_CLASS,
            !open && "rounded-b-xl",
          )}
          onMouseDown={(event) => {
            if (isWindowPress(event)) event.preventDefault();
          }}
          onClick={(event) => {
            if (opensFromHeader(event.target as Partial<HeaderClickTarget> | null, event.currentTarget)) {
              openTask(epic.id, event);
            }
          }}
        >
          <div className="flex h-6 min-w-0 items-center gap-1.5">
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-expanded={open}
              aria-label={
                open ? `Hide the tasks of epic ${taskLabel(epic)}` : `Show the tasks of epic ${taskLabel(epic)}`
              }
              onClick={() => setOpen(!open)}
            >
              <ChevronRightIcon className={cn("size-3.5 transition-transform", open && "rotate-90")} />
            </Button>
            <button
              type="button"
              className="flex h-6 min-w-0 flex-1 items-center gap-1.5 rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-current={selected || undefined}
              onClick={(event) => openTask(epic.id, event)}
            >
              <GroupIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{taskLabel(epic)}</span>
              <span className="min-w-0 truncate text-sm font-medium text-foreground/90">{epic.title}</span>
              {working ? <AgentWorkingText /> : null}
              {epic.archivedAt ? (
                <Badge variant="secondary" size="sm">
                  Archived
                </Badge>
              ) : null}
            </button>
            {epic.archivedAt ? null : <ArchiveButton task={epic} />}
          </div>
          <div className="flex h-6 min-w-0 items-center gap-1 ps-1.5">
            {/* No min-w-0: the count always shows, and the bar gives way first. */}
            <span className="flex flex-1 items-center gap-1.5" title={describeEpicRollup(rollup)}>
              <EpicRollupBar rollup={rollup} className="min-w-0 flex-1" />
              <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                {rollup.done}/{rollup.total}
              </span>
            </span>
            {/* Closed by hand: how, since its tasks alone may not add up to Done. */}
            {resolution ? (
              <Badge variant="secondary" size="sm" className="min-w-0 shrink">
                <span className="truncate">{resolution}</span>
              </Badge>
            ) : null}
            <EpicBranchBadge epic={epic} compact />
            <EpicActions epic={epic} />
            {mark ? <WorkingMark by="agent" /> : null}
          </div>
        </div>
      </CardContextMenu>
      {open ? (
        <ul className="flex flex-col gap-0.5 border-t border-border/40 p-1">
          {tasks.map((task) => (
            <li key={task.id}>
              <button
                type="button"
                // Lets dependency lines find the task inside the card.
                data-task-card={task.id}
                className={cn(
                  "flex w-full min-w-0 items-baseline gap-1.5 rounded-md px-2 py-1 text-start text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  task.id === selectedTaskId ? "bg-sidebar-row-selected" : "hover:bg-accent/40",
                  task.archivedAt && "dim-60",
                )}
                aria-current={task.id === selectedTaskId || undefined}
                onMouseDown={(event) => {
                  if (isWindowPress(event)) event.preventDefault();
                }}
                onClick={(event) => openTask(task.id, event)}
              >
                <span className="shrink-0 tabular-nums text-muted-foreground">{taskLabel(task)}</span>
                <span className="min-w-0 truncate text-foreground/90">{task.title}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
});
