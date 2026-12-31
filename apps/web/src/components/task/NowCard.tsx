import { actorTitle, needsApproval, type AttentionReason, type TaskDetail } from "@repo/contracts";
import {
  CheckIcon,
  ChevronRightIcon,
  ClipboardPasteIcon,
  ListTodoIcon,
  MessageCircleQuestionIcon,
  MessageSquareQuoteIcon,
  PlayIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import { flushSync } from "react-dom";

import { EditingControls } from "~/components/layout/OfflineBanner";
import { Markdown } from "~/components/markdown/Markdown";
import { FlagRetryButton } from "~/components/sail/FlagRetryButton";
import { gateNotice } from "~/components/sail/gate.logic";
import { ShowWaitingButton } from "~/components/sail/ShowWaitingButton";
import { CardGroup, CardHeading } from "~/components/shared/CardGroup";
import { LinkedText } from "~/components/shared/LinkedText";
import { Button } from "~/components/ui/button";
import { flashElement } from "~/lib/flashElement";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";
import { useDismissAttention, useDismissAttentionRequest, useRestoreAttention } from "~/state/mutations";
import { useSectionLayout, useTaskPanelPrefs } from "~/state/ui";
import { flagText, stripFlags } from "./attentionFlags.logic";
import { ClampedMarkdown } from "./ClampedMarkdown";
import { useRemoveTaskLink } from "./LinksSection";
import { NowRow } from "./NowRow";
import { shownBlocks } from "./pageLayout.logic";
import { usePanelTaskLinks } from "./PanelTaskLinks";
import type { PlanEditorMode } from "./PlanEditor";
import { PullRequestRow, type PrLink } from "./PullRequestRow";
import { NAV_ATTRIBUTE, PR_ATTENTION, type SectionId } from "./sections.logic";
import { StepSegments, StepStatusGlyph } from "./StepVisuals";
import type { PlanActions } from "./usePlanActions";
import { useSectionRuns } from "./useSectionRuns";
import { useTaskStates } from "./useTaskStates";

/** Dismiss is on every flag, so it is the quiet button beside the one that does something. */
function DismissButton({ title, onClick }: { title: string; onClick: () => void }) {
  const readOnly = useReadOnly();
  return (
    <Button
      size="icon-xs"
      variant="ghost-muted"
      className="-me-1.5"
      aria-label="Dismiss"
      title={title}
      disabled={readOnly}
      onClick={onClick}
    >
      <XIcon />
    </Button>
  );
}

/** An epic has no steps, and a task for a person or closed without a plan needs none. */
export const hasNoStep = (task: TaskDetail) =>
  task.kind === "epic" || (task.progress.total === 0 && (task.manual || !!task.resolution));

type WritePlan = (mode: PlanEditorMode) => void;

/**
 * The first card of the page: what needs the user, what the task is in (closed, moving, importing), its step, its pull
 * requests and the last handover, so coming back to a task needs no digging. Renders nothing when there is none of those.
 */
export function NowCard({
  task,
  actions,
  onWritePlan,
}: {
  task: TaskDetail;
  actions: PlanActions;
  onWritePlan: WritePlan;
}) {
  const { mutate: dismiss } = useDismissAttention();
  const { mutate: dismissRequest } = useDismissAttentionRequest();
  const readOnly = useReadOnly();
  const prs = task.links.filter((link): link is PrLink => link.kind === "pr");
  const request = task.attentionRequest;
  // A flag about the pull request is on the pull request's own row.
  const flags = stripFlags(task.attention).filter((f) => !(prs.length > 0 && PR_ATTENTION.includes(f.kind)));
  const notice = gateNotice(task);
  const noStep = hasNoStep(task);
  const remove = useRemoveTaskLink(task.id);
  const states = useTaskStates(task);
  const layout = useSectionLayout();
  const { reviewFlagged } = useSectionRuns(task);
  // Hidden in Customize sections, it has nothing to show.
  const reviewShown = shownBlocks(layout, []).some((block) => block.sections.includes("review"));
  if (
    !request &&
    !flags.length &&
    !states.length &&
    noStep &&
    !prs.length &&
    !task.lastNote &&
    !task.dismissedAttention.length
  )
    return null;
  return (
    <section aria-label="Now" className="space-y-2.5">
      <CardHeading
        title="Now"
        headerAction={
          task.attention.length > 1 ? (
            <Button
              size="xs"
              variant="ghost-muted"
              className="-me-1.75"
              disabled={readOnly}
              title="Hide every flag on this task. One comes back if what raised it changes."
              onClick={() => dismiss({ taskId: task.id })}
            >
              Dismiss all
            </Button>
          ) : null
        }
      />
      <CardGroup>
        {request ? (
          <NowRow
            icon={<MessageCircleQuestionIcon />}
            tone="warning"
            name={`${request.actor === "board" ? "The board" : actorTitle(request.actor)} asked you to look at this`}
            about={formatRelativeTimeLabel(request.requestedAt)}
            actions={<DismissButton title="Dismiss" onClick={() => dismissRequest(task.id)} />}
          >
            <p className="text-sm whitespace-pre-wrap text-foreground/85 wrap-anywhere">
              <LinkedText>{request.message}</LinkedText>
            </p>
          </NowRow>
        ) : null}
        {notice?.needed ? (
          <NowRow icon={<ShieldAlertIcon />} tone="warning" name="Needs approval" detail={notice.text}>
            {notice.listed ? <ShowWaitingButton /> : null}
          </NowRow>
        ) : null}
        {flags.map((flag) => (
          <NowRow
            key={flag.key}
            icon={flagIcon(flag)}
            tone={flag.severity === "error" ? "error" : "warning"}
            name={flagText(flag).name}
            actions={
              <>
                {(flag.kind.startsWith("review_") || (flag.kind === "sail" && reviewFlagged)) && reviewShown ? (
                  <Button size="xs" variant="outline" title="Open Reviews" onClick={() => showSection("review")}>
                    {flag.kind === "review_stuck" ? "Show findings" : "Show review"}
                  </Button>
                ) : null}
                {flag.kind === "sail" ? <FlagRetryButton task={task} /> : null}
                <DismissButton
                  title="Dismiss. It comes back if what raised it changes."
                  onClick={() => dismiss({ taskId: task.id, key: flag.key })}
                />
              </>
            }
          >
            <FlagMessage flag={flag} />
          </NowRow>
        ))}
        {states}
        {noStep ? null : <StepRow task={task} actions={actions} onWritePlan={onWritePlan} />}
        {prs.map((link) => (
          <PullRequestRow key={link.id} task={task} link={link} onRemove={() => remove(link.id)} />
        ))}
        {task.lastNote ? <HandoverRow note={task.lastNote} /> : null}
        {task.dismissedAttention.length ? <DismissedRow task={task} /> : null}
      </CardGroup>
    </section>
  );
}

/** Opens a folded section for this visit and scrolls to it, as the strip of section icons does. */
function showSection(id: SectionId) {
  flushSync(() => useTaskPanelPrefs.getState().openForVisit(id));
  const section = document.querySelector<HTMLElement>(`[data-task-page] [${NAV_ATTRIBUTE}="${id}"]`);
  if (!section) return;
  const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  section.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "nearest" });
  flashElement(section, "section-flash");
}

const flagIcon = (flag: AttentionReason) =>
  flag.kind.startsWith("review_") ? <ShieldCheckIcon /> : <TriangleAlertIcon />;

function FlagMessage({ flag }: { flag: AttentionReason }) {
  const { message } = flagText(flag);
  return message ? (
    <p className="text-sm text-foreground/85 wrap-anywhere">
      <LinkedText>{message}</LinkedText>
    </p>
  ) : null;
}

const STEP_STATE = { in_progress: "In progress", blocked: "Blocked", todo: "Up next" } as const;

function StepRow({ task, actions, onWritePlan }: { task: TaskDetail; actions: PlanActions; onWritePlan: WritePlan }) {
  const current = task.currentStep;
  const step = current ? task.phases.flatMap((p) => p.steps).find((s) => s.id === current.id) : undefined;
  const { done, total } = task.progress;
  const progress = (
    <span className="inline-flex items-center gap-2 align-middle">
      <StepSegments statuses={task.stepStatuses} className="w-20" />
      <span className="tabular-nums">
        {done}/{total}
      </span>
    </span>
  );
  if (total === 0) {
    return (
      <NowRow
        icon={<ListTodoIcon />}
        name="No plan yet"
        detail={
          task.status === "backlog" ? "Tasks need a plan before they can leave Backlog." : "This task has no steps."
        }
        actions={
          <EditingControls>
            <Button size="xs" variant="outline" onClick={() => onWritePlan("paste")}>
              <ClipboardPasteIcon />
              Paste plan
            </Button>
            <Button size="xs" onClick={() => onWritePlan("outline")}>
              Write plan
            </Button>
          </EditingControls>
        }
      />
    );
  }
  if (!current) {
    return <NowRow icon={<CheckIcon />} tone="success" name="All steps complete" actions={progress} />;
  }
  const state = STEP_STATE[current.status as keyof typeof STEP_STATE] ?? "Up next";
  return (
    <NowRow
      icon={<StepStatusGlyph status={current.status} />}
      tone={current.status === "blocked" ? "warning" : current.status === "in_progress" ? "info" : "muted"}
      name={current.title}
      detail={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span>
            {state} · {current.phaseTitle} · {current.index}
          </span>
          {progress}
        </span>
      }
      actions={
        <EditingControls>
          {needsApproval(task) ? null : current.status === "todo" ? (
            <Button size="xs" variant="outline" onClick={() => actions.setStepStatus(current.id, "in_progress")}>
              <PlayIcon />
              Start
            </Button>
          ) : current.status === "in_progress" ? (
            <Button size="xs" variant="outline" onClick={() => actions.setStepStatus(current.id, "done")}>
              <CheckIcon />
              Mark done
            </Button>
          ) : null}
        </EditingControls>
      }
    >
      {step?.notes?.trim() ? <ClampedMarkdown key={step.id} text={step.notes} /> : null}
    </NowRow>
  );
}

/** The heading an agent's handover note starts with says what the row's title does. */
const withoutHeading = (text: string) => text.replace(/^\s*#+\s*handover\s*\n+/i, "");

function HandoverRow({ note }: { note: NonNullable<TaskDetail["lastNote"]> }) {
  const [open, setOpen] = useState(false);
  const taskLinks = usePanelTaskLinks();
  const text = withoutHeading(note.text);
  return (
    <NowRow
      icon={<MessageSquareQuoteIcon />}
      name="Last handover"
      about={`${note.actor} · ${formatRelativeTimeLabel(note.at)}`}
      expanded={open}
      target={{ onClick: () => setOpen(!open) }}
    >
      {open ? (
        <Markdown size="sm" taskLinks={taskLinks}>
          {text}
        </Markdown>
      ) : (
        <p className="line-clamp-2 text-sm text-foreground/85 wrap-anywhere">
          <LinkedText>{text.replace(/[*`]/g, "")}</LinkedText>
        </p>
      )}
    </NowRow>
  );
}

function DismissedRow({ task }: { task: TaskDetail }) {
  const { mutate: restore } = useRestoreAttention();
  const readOnly = useReadOnly();
  const [open, setOpen] = useState(false);
  const dismissed = task.dismissedAttention;
  return (
    <div className="px-3 sm:px-4">
      <div className="flex min-h-9 items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-start text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <ChevronRightIcon aria-hidden className={cn("size-4 shrink-0 transition-transform", open && "rotate-90")} />
          {dismissed.length} dismissed
        </button>
        {open && dismissed.length > 1 ? (
          <Button size="xs" variant="ghost-muted" disabled={readOnly} onClick={() => restore({ taskId: task.id })}>
            Restore all
          </Button>
        ) : null}
      </div>
      {open
        ? dismissed.map((flag) => (
            <div key={flag.key} className="flex items-center gap-3 pb-2.5 ps-6">
              <div className="min-w-0 flex-1">
                <p className="text-sm text-muted-foreground wrap-anywhere">
                  <LinkedText>{flag.message}</LinkedText>
                </p>
                <p className="text-xs text-faint-80">
                  {flag.dismissedBy} · {formatRelativeTimeLabel(flag.dismissedAt)}
                </p>
              </div>
              <Button
                size="xs"
                variant="outline"
                disabled={readOnly}
                onClick={() => restore({ taskId: task.id, key: flag.key })}
              >
                <RotateCcwIcon />
                Restore
              </Button>
            </div>
          ))
        : null}
    </div>
  );
}
