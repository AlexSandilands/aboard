import { taskLabel } from "@repo/contracts";
// Row styling adapted from T3 Code's SidebarThreadRow (Sidebar.tsx), MIT — see NOTICE.
import type { AttentionReason, CommandRun, Project, TaskSummary } from "@repo/contracts";
import { TerminalIcon } from "lucide-react";
import { memo, useCallback, useMemo, useState } from "react";
import { askedBy, askTitle } from "~/components/commands/commandAsks.logic";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { SailIcon } from "~/components/sail/SailIcon";
import { tasksToStart, waitingTitle } from "~/components/sail/startTasks.logic";
import { SidebarGroup, useSidebar } from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import { useCommandAsks } from "~/state/queries";
import { useDialogs } from "~/state/ui";
import { AttentionIcon, ATTENTION_TONE } from "~/components/board/attention";
import {
  attentionDetail,
  attentionLabel,
  attentionItems,
  topAttention,
  type AttentionItem,
} from "~/components/board/board.logic";
import { useOpenTask, useSelectedTaskId } from "~/components/board/boardNavigation";

/**
 * "Needs attention": every task with an attention reason, errors first, with tasks sharing a waiting or failed T3
 * thread (a bulk planning session) collapsed into one row. The commands that wait for a yes come first,
 * then the tasks that wait for one to start, as one row.
 * Hidden when empty.
 */
export function AttentionSection({
  tasks,
  projects,
}: {
  tasks: ReadonlyArray<TaskSummary>;
  projects: ReadonlyArray<Project>;
}) {
  const [expanded, setExpanded] = useState(true);
  const attention = useAttention(tasks);
  if (attention.count === 0) return null;

  return (
    <SidebarGroup>
      <CollapsibleSectionHeader
        expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        accessory={<span className="shrink-0 text-2xs tabular-nums">{attention.count}</span>}
      >
        Needs attention
      </CollapsibleSectionHeader>
      {expanded ? <AttentionList {...attention} projects={projects} /> : null}
    </SidebarGroup>
  );
}

/** What needs attention, how many rows that is, and the worst of it. */
export function useAttention(tasks: ReadonlyArray<TaskSummary>) {
  const items = useMemo(() => attentionItems(tasks), [tasks]);
  const waiting = useMemo(() => tasksToStart(tasks).length, [tasks]);
  const commands = useCommandAsks();
  const failed = tasks.some((task) => topAttention(task.attention)?.severity === "error");
  const severity: AttentionReason["severity"] = failed ? "error" : "warning";
  return { items, waiting, commands, severity, count: commands.length + items.length + (waiting > 0 ? 1 : 0) };
}

/** The rows of "Needs attention", in the sidebar or in the panel beside the rail. */
export function AttentionList({
  items,
  waiting,
  commands,
  projects,
  onPick,
}: {
  items: ReadonlyArray<AttentionItem>;
  /** How many tasks wait for a yes to start. */
  waiting: number;
  /** The commands that wait for the owner's yes. */
  commands: readonly CommandRun[];
  projects: ReadonlyArray<Project>;
  onPick?: () => void;
}) {
  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const selectedTaskId = useSelectedTaskId();
  const openTask = useOpenTask();
  const open = useCallback(
    (taskId: string) => {
      onPick?.();
      return openTask(taskId);
    },
    [openTask, onPick],
  );
  return (
    <ul className="flex flex-col">
      {commands.map((ask) => (
        <CommandAskRow key={ask.id} ask={ask} onPick={onPick} />
      ))}
      {waiting > 0 ? <StartTasksRow waiting={waiting} onPick={onPick} /> : null}
      {items.map((item) =>
        item.type === "thread" ? (
          <ThreadAttentionRow
            key={item.key}
            item={item}
            project={projectById.get(item.tasks[0]!.projectId) ?? null}
            selectedTaskId={selectedTaskId}
            onOpen={open}
          />
        ) : (
          <AttentionRow
            key={item.key}
            task={item.task}
            reasons={item.reasons}
            project={projectById.get(item.task.projectId) ?? null}
            selected={item.task.id === selectedTaskId}
            onOpen={open}
          />
        ),
      )}
    </ul>
  );
}

/** A command that waits for the owner's yes (ADR 0061), which opens its window. */
function CommandAskRow({ ask, onPick }: { ask: CommandRun; onPick: (() => void) | undefined }) {
  const { setOpenMobile } = useSidebar();
  return (
    <li className="list-none py-0.5">
      <button
        type="button"
        className="w-full cursor-pointer rounded-md px-(--sidebar-row-content-inset) py-(--sidebar-content-inset) text-left outline-none select-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => {
          setOpenMobile(false);
          onPick?.();
          useDialogs.getState().openCommandAsk(ask.id);
        }}
      >
        <span className="flex h-5 min-w-0 items-center gap-1.5 text-xs font-medium">
          <TerminalIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-secondary-label">Command</span>
          <span className={cn("inline-flex shrink-0 items-center gap-1", ATTENTION_TONE.warning)}>
            <AttentionIcon severity="warning" className="size-4" />
            Needs your yes
          </span>
        </span>
        <span className="mt-1 block text-sm text-label-faint-90 wrap-anywhere">{askTitle(ask)}</span>
        <span className="mt-0.5 block truncate text-xs text-faint-60">{askedBy(ask)}</span>
      </button>
    </li>
  );
}

/** The tasks Sail is on for that wait for the owner's yes: one row however many, which opens "Start these tasks?". */
function StartTasksRow({ waiting, onPick }: { waiting: number; onPick: (() => void) | undefined }) {
  const { setOpenMobile } = useSidebar();
  return (
    <li className="list-none py-0.5">
      <button
        type="button"
        className="w-full cursor-pointer rounded-md px-(--sidebar-row-content-inset) py-(--sidebar-content-inset) text-left outline-none select-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => {
          // On a narrow window the sidebar is a sheet, which would cover a task opened from the window.
          setOpenMobile(false);
          onPick?.();
          useDialogs.getState().openStartTasks();
        }}
      >
        <span className="flex h-5 min-w-0 items-center gap-1.5 text-xs font-medium">
          <SailIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-secondary-label">Sail</span>
          <span className={cn("inline-flex shrink-0 items-center gap-1", ATTENTION_TONE.warning)}>
            <AttentionIcon severity="warning" className="size-4" />
            Needs approval
          </span>
        </span>
        <span className="mt-1 block text-sm text-label-faint-90">{waitingTitle(waiting)}</span>
      </button>
    </li>
  );
}

const AttentionRow = memo(function AttentionRow({
  task,
  reasons,
  project,
  selected,
  onOpen,
}: {
  task: TaskSummary;
  reasons: ReadonlyArray<AttentionReason>;
  project: Project | null;
  selected: boolean;
  onOpen: (taskId: string) => unknown;
}) {
  const reason = topAttention(reasons);
  if (!reason) return null;
  const detail = attentionDetail(reason);
  return (
    <li className="list-none py-0.5 [contain-intrinsic-size:auto_78px] [content-visibility:auto]">
      <div
        role="button"
        tabIndex={0}
        aria-current={selected || undefined}
        aria-label={`${taskLabel(task)} ${task.title}: ${reason.message}`}
        className={cn(
          "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          selected
            ? "bg-sidebar-row-selected text-sidebar-foreground"
            : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover",
        )}
        onClick={() => onOpen(task.id)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          onOpen(task.id);
        }}
      >
        <div
          className={cn(
            "relative z-10 px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)",
            detail !== null && "h-[4.875rem]",
          )}
        >
          <div className="flex h-5 min-w-0 items-center gap-1.5">
            {project ? <ProjectFavicon title={project.title} icon={project.icon} className="size-4 shrink-0" /> : null}
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-secondary-label">
              {project?.title ?? ""}
            </span>
            <span
              className={cn(
                "ml-auto inline-flex shrink-0 items-center gap-1 text-xs font-medium",
                ATTENTION_TONE[reason.severity],
              )}
            >
              <AttentionIcon severity={reason.severity} className="size-4" />
              {attentionLabel(reason)}
            </span>
          </div>
          <div className="mt-1 flex min-w-0">
            <span
              className={cn(
                "truncate text-sm group-focus-visible/sidebar-row:text-foreground group-has-focus-visible/sidebar-row:text-foreground group-hover/sidebar-row:text-foreground",
                selected ? "text-foreground" : "text-label-faint-90",
              )}
            >
              <span className="font-mono text-faint-70">{taskLabel(task)}</span> {task.title}
            </span>
          </div>
          {detail !== null ? (
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs">
              <span className="min-w-0 flex-1 truncate text-faint-60">{detail}</span>
            </div>
          ) : null}
        </div>
      </div>
    </li>
  );
});

type ThreadItem = Extract<AttentionItem, { type: "thread" }>;

/** One waiting or failed thread shared by several tasks: the row opens the first, each number opens its own. */
const ThreadAttentionRow = memo(function ThreadAttentionRow({
  item,
  project,
  selectedTaskId,
  onOpen,
}: {
  item: ThreadItem;
  project: Project | null;
  selectedTaskId: string | null;
  onOpen: (taskId: string) => unknown;
}) {
  const { reason, tasks } = item;
  const first = tasks[0]!;
  const selected = tasks.some((task) => task.id === selectedTaskId);
  return (
    <li className="list-none py-0.5 [contain-intrinsic-size:auto_78px] [content-visibility:auto]">
      <div
        role="button"
        tabIndex={0}
        aria-current={selected || undefined}
        aria-label={`${item.title}, ${tasks.map((t) => taskLabel(t)).join(", ")}: ${reason.message}`}
        className={cn(
          "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          selected
            ? "bg-sidebar-row-selected text-sidebar-foreground"
            : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover",
        )}
        onClick={() => onOpen(first.id)}
        onKeyDown={(event) => {
          // Keys on a task number belong to that button.
          if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          onOpen(first.id);
        }}
      >
        <div className="relative z-10 h-[4.875rem] px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)">
          <div className="flex h-5 min-w-0 items-center gap-1.5">
            {project ? <ProjectFavicon title={project.title} icon={project.icon} className="size-4 shrink-0" /> : null}
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-secondary-label">
              {project?.title ?? ""}
            </span>
            <span
              className={cn(
                "ml-auto inline-flex shrink-0 items-center gap-1 text-xs font-medium",
                ATTENTION_TONE[reason.severity],
              )}
            >
              <AttentionIcon severity={reason.severity} className="size-4" />
              {attentionLabel(reason)}
            </span>
          </div>
          <div className="mt-1 flex min-w-0">
            <span
              className={cn(
                "truncate text-sm group-focus-visible/sidebar-row:text-foreground group-has-focus-visible/sidebar-row:text-foreground group-hover/sidebar-row:text-foreground",
                selected ? "text-foreground" : "text-label-faint-90",
              )}
            >
              {item.title}
            </span>
          </div>
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs">
            <span className="flex min-w-0 flex-1 gap-1.5 overflow-hidden font-mono text-faint-70">
              {tasks.map((task) => (
                <button
                  key={task.id}
                  type="button"
                  title={task.title}
                  className="shrink-0 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpen(task.id);
                  }}
                >
                  {taskLabel(task)}
                </button>
              ))}
            </span>
          </div>
        </div>
      </div>
    </li>
  );
});
