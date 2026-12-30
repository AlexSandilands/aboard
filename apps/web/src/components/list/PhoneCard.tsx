import { STATUS_LABELS, taskLabel, type Machine, type TaskSummary } from "@repo/contracts";
import { EllipsisIcon, GroupIcon, LockIcon } from "lucide-react";
import { memo } from "react";
import { ATTENTION_TONE, AttentionIcon } from "~/components/board/attention";
import { useBoardContext } from "~/components/board/BoardContext";
import { attentionDetail, attentionLabel } from "~/components/board/board.logic";
import { useEpicFilter } from "~/components/board/boardNavigation";
import { CardContextMenu, SingleMenuItems } from "~/components/board/CardContextMenu";
import { cardLinks } from "~/components/board/cardLinks.logic";
import { linkHandlers, PrStatusChip } from "~/components/board/CardLinks";
import { PICKED_CARD, PICKED_ROW, PickBox } from "~/components/board/PickBox";
import { pickOnBox } from "~/components/board/pickPress";
import { blockedLabel } from "~/components/board/dependencies.logic";
import { DueChip } from "~/components/board/TaskCard";
import { Elapsed } from "~/components/board/Elapsed";
import { TaskSegments } from "~/components/board/TaskProgress";
import { DescriptionExcerpt } from "~/components/filter/DescriptionExcerpt";
import { LabelChip } from "~/components/labels/LabelChip";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { ProjectFavicon } from "~/components/project/ProjectFavicon";
import { importPendingLabel } from "~/components/task/import.logic";
import { resolutionLabel } from "~/components/task/resolution.logic";
import { MachineNumber } from "~/components/task/RunOn";
import { placementOf } from "~/components/task/runOn.logic";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Menu, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";
import { useFleet } from "~/state/fleet";
import { useBoardPick, useDialogs } from "~/state/ui";
import { needAction, shownStep, type NeedAction, type TaskNow } from "./list.logic";
import { MoveItems } from "./MoveMenu";
import { StatusMark } from "./StatusMark";
import { Highlighted, NowMark, PriorityStar, useTaskNow } from "./TaskParts";
import { useTaskPress } from "./useTaskPress";

const NO_MACHINES: Machine[] = [];

/** Fewer beside a project's name: with both, neither can be read. */
const labelLimit = (showProject: boolean) => (showProject ? 1 : 2);

export interface PhoneTaskProps {
  task: TaskSummary;
  /** Shows which project it is from: where tasks of several are mixed. */
  showProject: boolean;
  /** Shows the status: among search results, which are of every status. */
  showStatus: boolean;
  search: string;
}

const isAttention = (now: TaskNow | null) => now?.kind === "attention" || now?.kind === "approval";

/** One task on a phone, as a card. Memoized on the task object, so an update draws only the card it is about. */
export const PhoneCard = memo(function PhoneCard({ task, showProject, showStatus, search }: PhoneTaskProps) {
  const { projects, labelColors } = useBoardContext();
  const inEpicView = useEpicFilter() !== null;
  const machines = useFleet().data?.machines ?? NO_MACHINES;
  const project = projects.find((p) => p.id === task.projectId);
  const picked = useBoardPick((s) => s.picked.includes(task.id));
  const now = useTaskNow(task);
  const press = useTaskPress(task.id);
  const action = needAction(task, now);
  const pr = cardLinks(task.links).find((link) => link.kind === "pr");
  const current = shownStep(task);
  // A blocked step is named in the reason already.
  const named = current !== null && now?.kind === "attention" && attentionDetail(now.reason) === current;
  const step = named ? null : (current ?? resolutionLabel(task));
  const fetching = importPendingLabel(task);
  const { done, total } = task.progress;
  const severity = now?.kind === "attention" ? now.reason.severity : now?.kind === "approval" ? "warning" : null;
  return (
    <CardContextMenu task={task} longPressPicks>
      <div
        role="listitem"
        data-task-card={task.id}
        data-pickable
        {...press}
        className={cn(
          "relative flex cursor-pointer flex-col gap-1 rounded-[14px] border border-border/60 bg-card-faint-40 px-3.5 pt-2.5 pb-3 select-none active:bg-accent/40",
          "[contain-intrinsic-size:auto_100px] [content-visibility:auto]",
          severity === "error" && "border-error/50 light:border-error",
          severity === "warning" && "border-warning/50 light:border-warning",
          task.archivedAt && "opacity-60",
          picked && PICKED_CARD,
        )}
      >
        {/* What doesn't fit goes on a line below: the ⋯ button's corner stays free. */}
        <div className="flex min-w-0 items-start gap-1.5 pe-9 text-[13px]">
          <div className="flex min-h-6 min-w-0 flex-1 flex-wrap content-center items-center gap-x-1.5 gap-y-1 py-0.5">
            {showStatus ? <Status task={task} /> : null}
            <MachineNumber task={task} placement={placementOf(task, project, machines)} />
            <PriorityStar task={task} />
            <Lock task={task} />
            {task.parent && !inEpicView ? (
              <span title={`In the epic ${task.parent.title}`} className="flex shrink-0 text-muted-foreground">
                <GroupIcon aria-hidden className="size-3.5" />
                <span className="sr-only">In the epic {task.parent.title}</span>
              </span>
            ) : null}
            {showProject && project ? (
              <span className="flex max-w-36 min-w-0 shrink items-center gap-1 text-xs">
                <ProjectFavicon title={project.title} icon={project.icon} className="size-3.5 shrink-0" />
                <span className="truncate">{project.title}</span>
              </span>
            ) : null}
            {task.manual ? (
              <Badge variant="outline" size="sm">
                Manual
              </Badge>
            ) : null}
            {task.archivedAt ? (
              <Badge variant="secondary" size="sm">
                Archived
              </Badge>
            ) : null}
            {task.labels.slice(0, labelLimit(showProject)).map((label) => (
              <LabelChip key={label} label={label} colors={labelColors} className="max-w-24 min-w-0 shrink" />
            ))}
            {pr ? <PrStatusChip link={pr} /> : null}
            {fetching ? (
              <span title={fetching} className="flex shrink-0 text-muted-foreground">
                <Spinner size="xs" />
                <span className="sr-only">{fetching}</span>
              </span>
            ) : null}
          </div>
          <span className="flex h-6 shrink-0 items-center gap-1.5">
            {task.dueDate && task.status !== "done" ? <DueChip dueDate={task.dueDate} /> : null}
            <Updated task={task} />
          </span>
        </div>
        <button
          type="button"
          data-row-title
          className="cursor-pointer rounded-sm text-start text-[17px]/snug font-medium outline-none [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Highlighted text={task.title} search={search} />
          {picked ? <span className="sr-only"> (picked)</span> : null}
        </button>
        <DescriptionExcerpt taskId={task.id} className="line-clamp-2 text-sm [overflow-wrap:anywhere]" />
        {now ? <NeedLine now={now} /> : null}
        {total > 0 || step || now?.kind === "working" ? (
          <div className="flex min-h-5 min-w-0 items-center gap-2 text-sm text-muted-foreground">
            {total > 0 ? <Progress task={task} done={done} total={total} /> : null}
            {step ? <span className="min-w-0 truncate">{step}</span> : null}
            {now?.kind === "working" ? (
              <span className="ms-auto shrink-0">
                <NowMark now={now} />
              </span>
            ) : null}
          </div>
        ) : null}
        {action ? <NeedButton task={task} action={action} /> : null}
        <More task={task} picked={picked} className="absolute top-0 right-0" />
      </div>
    </CardContextMenu>
  );
});

/** The same as two lines without a card's box, so more of them fit. It leaves out the labels, the epic and the PR. */
export const PhoneRow = memo(function PhoneRow({ task, showProject, showStatus, search }: PhoneTaskProps) {
  const { projects } = useBoardContext();
  const machines = useFleet().data?.machines ?? NO_MACHINES;
  const project = projects.find((p) => p.id === task.projectId);
  const picked = useBoardPick((s) => s.picked.includes(task.id));
  const now = useTaskNow(task);
  const press = useTaskPress(task.id);
  const step = shownStep(task) ?? resolutionLabel(task);
  const { done, total } = task.progress;
  return (
    <CardContextMenu task={task} longPressPicks>
      <div
        role="listitem"
        data-task-card={task.id}
        data-pickable
        {...press}
        className={cn(
          "flex min-h-15 cursor-pointer items-center border-b border-border/65 ps-4 select-none active:bg-accent/40",
          "[contain-intrinsic-size:auto_60px] [content-visibility:auto]",
          task.archivedAt && "opacity-60",
          picked && PICKED_ROW,
        )}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-2">
          <button
            type="button"
            data-row-title
            className="min-w-0 cursor-pointer truncate rounded-sm text-start text-base font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Highlighted text={task.title} search={search} />
            {picked ? <span className="sr-only"> (picked)</span> : null}
          </button>
          <DescriptionExcerpt short taskId={task.id} className="truncate text-[13px]" />
          <div className="flex h-5 min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
            {showStatus ? <Status task={task} /> : null}
            <MachineNumber task={task} placement={placementOf(task, project, machines)} />
            <PriorityStar task={task} />
            <Lock task={task} />
            {showProject && project ? (
              <span title={project.title} className="flex shrink-0">
                <ProjectFavicon title={project.title} icon={project.icon} className="size-3.5" />
                <span className="sr-only">{project.title}</span>
              </span>
            ) : null}
            {total > 0 ? <Progress task={task} done={done} total={total} /> : null}
            {now && now.kind !== "blocked" ? <NowMark now={now} iconOnly={now.kind === "working"} /> : null}
            {step && !isAttention(now) ? <span className="min-w-0 truncate">{step}</span> : null}
            <span className="ms-auto shrink-0">
              <Updated task={task} />
            </span>
          </div>
        </div>
        <More task={task} picked={picked} />
      </div>
    </CardContextMenu>
  );
});

function Status({ task }: { task: TaskSummary }) {
  return (
    <>
      <StatusMark status={task.status} />
      <span className="sr-only">{STATUS_LABELS[task.status]}</span>
    </>
  );
}

/** What it waits for, whatever else is going on with it. */
function Lock({ task }: { task: TaskSummary }) {
  const label = blockedLabel(task);
  if (!label) return null;
  return (
    <span title={label} className="flex shrink-0 text-muted-foreground">
      <LockIcon aria-hidden className="size-3.5" />
      <span className="sr-only">{label}</span>
    </span>
  );
}

function Progress({ task, done, total }: { task: TaskSummary; done: number; total: number }) {
  return (
    <>
      <TaskSegments steps={task.stepStatuses} done={done} total={total} />
      <span className="shrink-0 tabular-nums">
        {done}/{total}
      </span>
    </>
  );
}

function Updated({ task }: { task: TaskSummary }) {
  return (
    <span title={new Date(task.updatedAt).toLocaleString()} className="text-[13px] text-secondary-label tabular-nums">
      <Elapsed since={task.updatedAt} />
    </span>
  );
}

/** Why the task needs the user, in full: there is no pointing at a phone's icon to read it. */
function NeedLine({ now }: { now: TaskNow }) {
  if (now.kind === "approval")
    return (
      <p className="text-sm">
        <NowMark now={now} />
      </p>
    );
  if (now.kind !== "attention") return null;
  const { reason } = now;
  const detail = attentionDetail(reason);
  return (
    <p className="flex gap-1.5 text-sm">
      <AttentionIcon severity={reason.severity} className="mt-[3px]" />
      <span className="line-clamp-3 min-w-0 [overflow-wrap:anywhere]">
        <span className={ATTENTION_TONE[reason.severity]}>{attentionLabel(reason)}</span>
        {detail ? <span className="text-muted-foreground"> · {detail}</span> : null}
      </span>
    </p>
  );
}

const ACTION_LABELS: Record<NeedAction["kind"], string> = {
  approve: "Approve",
  answer: "Answer",
  pr: "See the pull request",
};

/** The one thing to do about it, where the app has it. */
function NeedButton({ task, action }: { task: TaskSummary; action: NeedAction }) {
  const label = ACTION_LABELS[action.kind];
  const shape = {
    variant: "outline",
    size: "default",
    className: "mt-1.5 h-9.5 w-fit text-sm",
    "aria-label": `${label}: ${taskLabel(task)}`,
  } as const;
  if (action.kind === "pr")
    return (
      <Button
        {...shape}
        {...linkHandlers}
        render={
          <a href={action.url} target="_blank" rel="noreferrer">
            {label}
          </a>
        }
      />
    );
  // Answering starts in the task, where the question and its thread are: the press goes on to the card, which opens it.
  if (action.kind === "answer") return <Button {...shape}>{label}</Button>;
  return (
    <EditingControls>
      <Button
        {...shape}
        {...linkHandlers}
        onClick={(event) => {
          event.stopPropagation();
          useDialogs.getState().openStartTasks();
        }}
      >
        {label}
      </Button>
    </EditingControls>
  );
}

/**
 * The ⋯ button: the statuses to move the task to, then its menu, which a long press opens elsewhere. While tasks are
 * picked a tick takes its place, as a tap anywhere on the card then picks it.
 */
function More({ task, picked, className }: { task: TaskSummary; picked: boolean; className?: string }) {
  const readOnly = useReadOnly();
  return (
    <div className={cn("shrink-0", className)}>
      <div className="group-data-picking/area:hidden">
        <Menu>
          <MenuTrigger
            render={
              <Button variant="ghost-muted" size="icon-xl">
                <EllipsisIcon />
              </Button>
            }
            disabled={readOnly}
            aria-label={`Menu of ${taskLabel(task)}. It is in ${STATUS_LABELS[task.status]}`}
            {...linkHandlers}
          />
          {/* Its clicks bubble through React to the card it is in, which would open the task. */}
          <MenuPopup align="end" className="min-w-52" {...linkHandlers}>
            {task.archivedAt ? null : (
              <>
                <MoveItems task={task} />
                <MenuSeparator />
              </>
            )}
            <SingleMenuItems task={task} moves={false} />
          </MenuPopup>
        </Menu>
      </div>
      {/* A control of its own, as a mouse in a narrow window opens the task anywhere else on the card. */}
      <PickBox
        share={picked ? "all" : "none"}
        label={`Pick ${taskLabel(task)}`}
        onPick={(event) => pickOnBox(event, task.id)}
        className="hidden size-11 justify-center group-data-picking/area:flex"
        markClassName="size-5 rounded-full"
      />
    </div>
  );
}
