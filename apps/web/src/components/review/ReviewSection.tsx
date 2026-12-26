import {
  reviewBadgeLabel,
  type AppSettings,
  type ReviewFinding,
  type TaskDetail,
  type TaskReview,
} from "@repo/contracts";
import { CheckIcon, CopyIcon, PlayIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { Markdown } from "~/components/markdown/Markdown";
import { copyPrompt, InlineInput } from "~/components/task/InlineInput";
import { ReviewModelPicker, Row } from "~/components/task/SailFlags";
import { automationUpdate, mayState, type AutomationChange } from "~/components/task/automation.logic";
import { PanelControl, ROW_HOVER_ACTION_CLASS } from "~/components/task/PanelControl";
import { TaskSection } from "~/components/task/TaskSection";
import { ReviewBadge } from "./ReviewBadge";
import { Badge } from "~/components/ui/badge";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import {
  fetchReviewPrompt,
  useResolveFinding,
  useStartReview,
  useUpdateTask,
  withLoadingToast,
} from "~/state/mutations";
import { useSettingsSelect } from "~/state/queries";
import {
  findingLocation,
  notReviewedText,
  reviewBadgeVariant,
  reviewControls,
  SEVERITY_VARIANT,
  sortFindings,
  visibleFindings,
} from "./review.logic";
import { EditingControls } from "~/components/layout/OfflineBanner";

const STATUS_LABEL: Record<ReviewFinding["status"], string> = {
  open: "Open",
  fixed: "Fixed",
  wont_fix: "Won't fix",
};

const autoReviewOf = (settings: AppSettings) => settings.autoReview;

const copyReviewPrompt = (taskId: string) =>
  void withLoadingToast("Loading the review prompt…", () => fetchReviewPrompt(taskId)).then(
    (prompt) => copyPrompt(prompt, "review prompt"),
    (error: unknown) =>
      toastManager.add({
        type: "error",
        title: "Couldn't load the review prompt",
        description: error instanceof Error ? error.message : String(error),
      }),
  );

/**
 * The task's local review: Run review (while a machine holds the task, where the reviewer works) and Copy prompt, its
 * Auto-review switch and reviewer model, the latest round's findings and anything still open from earlier rounds.
 */
export function ReviewSection({ task }: { task: TaskDetail }) {
  const globalReview = useSettingsSelect(autoReviewOf) ?? false;
  const { mutate: startReview, isPending: starting } = useStartReview();
  const { mutate: updateTask } = useUpdateTask();
  const controls = reviewControls(task);

  const latest = task.reviews.at(-1);
  const earlierOpen = task.reviews.slice(0, -1).flatMap((r) => visibleFindings(r, false));
  const effectiveOn = mayState(task, globalReview).review;
  const change = (next: AutomationChange) => updateTask({ id: task.id, ...automationUpdate(next, globalReview) });

  return (
    <TaskSection
      title="Local review"
      summary={task.review && <ReviewBadge summary={task.review} />}
      actions={
        <EditingControls>
          {controls.copyPrompt ? (
            <PanelControl
              part="meta"
              title="Copy the review loop prompt, to run it in an agent session on the machine with the task's checkout"
              onClick={() => copyReviewPrompt(task.id)}
            >
              <CopyIcon className="size-3.5" />
              Copy prompt
            </PanelControl>
          ) : null}
          {controls.runReview ? (
            <PanelControl
              part="meta"
              title={`Open a new review round; an agent or the board's reviewer on ${task.hold?.machineName ?? "the machine"} picks it up`}
              disabled={starting || controls.runBusy}
              onClick={() => startReview(task.id)}
            >
              {starting ? <Spinner size="sm" /> : <PlayIcon className="size-3.5" />}
              Run review
            </PanelControl>
          ) : null}
        </EditingControls>
      }
    >
      {controls.settings ? (
        <EditingControls>
          <div className="flex flex-col gap-1 px-1.5 pb-1">
            <Row
              label="Auto-review"
              hint="Open a review round when the task moves to Review. It follows the board's Auto-review setting until you change it here"
            >
              <Switch
                size="sm"
                checked={effectiveOn}
                aria-label="Auto-review"
                onCheckedChange={(on) => change({ setting: "may", flag: "review", on })}
              />
            </Row>
            <Row
              label="Reviewer"
              hint="The model that reviews this task: a tier, a custom model or a provider's model. Inherit follows the project, then the board"
            >
              <ReviewModelPicker task={task} onChange={(model) => change({ setting: "reviewModel", model })} />
            </Row>
          </div>
        </EditingControls>
      ) : null}
      {latest && task.review ? (
        <div className="flex flex-col gap-1 px-1.5">
          <RoundHeader review={latest} badge={task.review} />
          {latest.findings.length === 0 && latest.status === "submitted" ? (
            <p className="px-1 py-1 text-xs text-muted-foreground">No findings.</p>
          ) : null}
          <FindingList taskId={task.id} findings={sortFindings(latest.findings)} />
          {earlierOpen.length ? (
            <>
              <p className="px-1 pt-2 text-2xs font-medium text-muted-foreground">Still open from earlier rounds</p>
              <FindingList taskId={task.id} findings={sortFindings(earlierOpen)} />
            </>
          ) : null}
        </div>
      ) : (
        <p className="px-3 pb-1 text-xs text-muted-foreground">{notReviewedText(effectiveOn, Boolean(task.hold))}</p>
      )}
    </TaskSection>
  );
}

function RoundHeader({ review, badge }: { review: TaskReview; badge: NonNullable<TaskDetail["review"]> }) {
  return (
    <div className="flex flex-col gap-1 px-1 pb-1">
      <div className="flex min-w-0 items-center gap-1.5 text-xs">
        <Badge variant={reviewBadgeVariant(badge)} size="sm">
          {reviewBadgeLabel(badge)}
        </Badge>
        <span className="truncate text-muted-foreground">
          Round {review.round} · {badge.round} of {badge.maxRounds} this cycle
          {review.reviewer ? ` · ${review.reviewer}` : ""}
          {review.skill ? ` · ${review.skill}` : ""}
        </span>
      </div>
      {review.summary ? <Markdown size="xs">{review.summary}</Markdown> : null}
      {review.error ? <p className="text-xs text-destructive-foreground">{review.error}</p> : null}
    </div>
  );
}

function FindingList({ taskId, findings }: { taskId: string; findings: ReadonlyArray<ReviewFinding> }) {
  return (
    <ul className="flex flex-col gap-0.5">
      {findings.map((f) => (
        <FindingRow key={f.id} taskId={taskId} finding={f} />
      ))}
    </ul>
  );
}

function FindingRow({ taskId, finding }: { taskId: string; finding: ReviewFinding }) {
  const { mutate: resolve } = useResolveFinding();
  const [expanded, setExpanded] = useState(finding.status === "open");
  const [declining, setDeclining] = useState(false);
  const location = findingLocation(finding);
  const open = finding.status === "open";
  const hasDetail = Boolean(finding.body || finding.suggestion || finding.resolutionNote);
  const set = (status: ReviewFinding["status"], note?: string) =>
    resolve({ taskId, finding: finding.id, status, ...(note ? { note } : {}) });

  return (
    <li className="group/row rounded-lg px-1 py-1 hover:bg-black/[0.035] dark:hover:bg-white/[0.05]">
      <div className="flex min-w-0 items-start gap-1.5">
        <Badge variant={SEVERITY_VARIANT[finding.severity]} size="sm" className="mt-0.5 capitalize">
          {finding.severity}
        </Badge>
        <button
          type="button"
          className={cn(
            "min-w-0 flex-1 text-left text-[13px] leading-snug outline-none focus-visible:ring-2 focus-visible:ring-ring",
            open ? "text-foreground/90" : "text-muted-foreground line-through decoration-muted-foreground/40",
          )}
          aria-expanded={hasDetail ? expanded : undefined}
          onClick={() => hasDetail && setExpanded((e) => !e)}
        >
          <span className="me-1.5 font-mono text-2xs text-muted-foreground">{finding.label}</span>
          {finding.title}
          {location ? <span className="ms-1.5 font-mono text-2xs text-muted-foreground">{location}</span> : null}
        </button>
        {!open ? (
          <Badge variant="outline" size="sm" className="mt-0.5">
            {STATUS_LABEL[finding.status]}
          </Badge>
        ) : null}
        <EditingControls>
          <div className={cn("flex shrink-0 items-center", ROW_HOVER_ACTION_CLASS)}>
            {open ? (
              <>
                <PanelControl part="icon" title="Mark fixed" onClick={() => set("fixed")}>
                  <CheckIcon className="size-3.5" />
                </PanelControl>
                <PanelControl part="icon" title="Won't fix…" onClick={() => setDeclining(true)}>
                  <XIcon className="size-3.5" />
                </PanelControl>
              </>
            ) : (
              <PanelControl part="icon" title="Reopen" onClick={() => set("open")}>
                <RotateCcwIcon className="size-3.5" />
              </PanelControl>
            )}
          </div>
        </EditingControls>
      </div>
      {declining ? (
        <EditingControls>
          <div className="mt-1 ps-1">
            <InlineInput
              value=""
              placeholder="Why won't this be fixed?"
              ariaLabel={`Reason for not fixing ${finding.label}`}
              onCommit={(note) => {
                setDeclining(false);
                set("wont_fix", note);
              }}
              onCancel={() => setDeclining(false)}
            />
          </div>
        </EditingControls>
      ) : null}
      {expanded && hasDetail ? (
        <div className="mt-1 flex flex-col gap-1 ps-1 text-muted-foreground">
          {finding.body ? <Markdown size="xs">{finding.body}</Markdown> : null}
          {finding.suggestion ? <Markdown size="xs">{`**Suggestion:** ${finding.suggestion}`}</Markdown> : null}
          {finding.resolutionNote ? (
            <Markdown size="xs">{`**${STATUS_LABEL[finding.status]}${finding.resolvedBy ? ` by ${finding.resolvedBy}` : ""}:** ${finding.resolutionNote}`}</Markdown>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
