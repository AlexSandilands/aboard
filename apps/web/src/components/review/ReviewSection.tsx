import { reviewBadgeLabel, type AppSettings, type ReviewFinding, type TaskDetail } from "@repo/contracts";
import {
  CheckIcon,
  CopyIcon,
  InfoIcon,
  OctagonAlertIcon,
  PlayIcon,
  RotateCcwIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { LinkedText } from "~/components/shared/LinkedText";
import { Markdown } from "~/components/markdown/Markdown";
import { copyPrompt, InlineInput } from "~/components/task/InlineInput";
import {
  FLAG_TONE,
  IN_LINE,
  OneRow,
  PartHeading,
  SettingRow,
  type RowTone,
  WarningLine,
} from "~/components/shared/OneRow";
import { ReviewModelPicker, useBoardReviewerProblem } from "~/components/task/SailFlags";
import { automationUpdate, mayState, type AutomationChange } from "~/components/task/automation.logic";
import { TaskSection } from "~/components/task/TaskSection";
import { reviewTitle } from "./ReviewBadge";
import { Button } from "~/components/ui/button";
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

const BADGE_TONE: Record<string, string> = {
  warning: "text-warning-foreground",
  error: "text-destructive-foreground",
  success: "text-success-foreground",
};

/**
 * The task's local review: what the last round found and what is still open from earlier ones, then the two settings,
 * which are touched once. Run review shows while a machine holds the task, where the reviewer works.
 */
export function ReviewSection({ task }: { task: TaskDetail }) {
  const globalReview = useSettingsSelect(autoReviewOf) ?? false;
  const { mutate: startReview, isPending: starting } = useStartReview();
  const { mutate: updateTask } = useUpdateTask();
  const controls = reviewControls(task);
  const problem = useBoardReviewerProblem(task);
  const latest = task.reviews.at(-1);
  const badge = task.review;
  const earlierOpen = task.reviews.slice(0, -1).flatMap((r) => visibleFindings(r, false));
  const effectiveOn = mayState(task, globalReview).review;
  const change = (next: AutomationChange) => updateTask({ id: task.id, ...automationUpdate(next, globalReview) });
  // One state, one colour: the flag's, as in Now, when the review has raised one.
  const flagged = task.attention.find((a) => a.kind.startsWith("review_"));
  const state = badge ? (
    <span
      className={flagged ? FLAG_TONE[flagged.severity] : BADGE_TONE[reviewBadgeVariant(badge)]}
      title={reviewTitle(badge)}
    >
      {reviewBadgeLabel(badge)}
    </span>
  ) : null;
  return (
    <TaskSection
      title="Local review"
      summary={state}
      actions={
        <EditingControls>
          {controls.copyPrompt ? (
            <Button
              size={controls.runReview ? "icon-xs" : "xs"}
              variant="ghost-muted"
              aria-label="Copy prompt"
              title="Copy the review loop prompt, to run it in an agent session on the machine with the task's checkout"
              onClick={() => copyReviewPrompt(task.id)}
            >
              <CopyIcon />
              {controls.runReview ? null : "Copy prompt"}
            </Button>
          ) : null}
          {controls.runReview ? (
            <Button
              size="xs"
              variant="ghost-muted"
              title={`Open a new review round; an agent or the board's reviewer on ${task.hold?.machineName ?? "the machine"} picks it up`}
              disabled={controls.runBusy}
              busy={starting}
              onClick={() => startReview(task.id)}
            >
              <PlayIcon />
              Run review
            </Button>
          ) : null}
        </EditingControls>
      }
    >
      {latest && badge ? (
        <>
          <PartHeading
            first
            title={[
              badge.round === latest.round
                ? `Round ${latest.round} of ${badge.maxRounds}`
                : `Round ${latest.round}, ${badge.round} of ${badge.maxRounds} this cycle`,
              latest.reviewer,
              latest.skill,
            ]
              .filter(Boolean)
              .join(" · ")}
            end={<span className="shrink-0">{state}</span>}
          />
          <div className={cn(IN_LINE, "pb-1.5")}>
            {latest.summary ? <Markdown size="sm">{latest.summary}</Markdown> : null}
            {latest.error ? (
              <p className="text-sm text-destructive-foreground wrap-anywhere">
                <LinkedText>{latest.error}</LinkedText>
              </p>
            ) : null}
            {latest.findings.length === 0 && latest.status === "submitted" ? (
              <p className="text-xs text-muted-foreground">No findings.</p>
            ) : null}
          </div>
          <Findings taskId={task.id} findings={sortFindings(latest.findings)} />
          {earlierOpen.length ? (
            <>
              <PartHeading title="Still open from earlier rounds" />
              <Findings taskId={task.id} findings={sortFindings(earlierOpen)} />
            </>
          ) : null}
        </>
      ) : (
        <p className={cn(IN_LINE, "py-1 text-xs text-muted-foreground")}>
          {notReviewedText(effectiveOn, Boolean(task.hold))}
        </p>
      )}
      {controls.settings ? (
        <>
          <div aria-hidden className="ms-6 mt-2 mb-1.5 border-t border-border/50" />
          <SettingRow
            name="Auto-review"
            info="Open a review round when the task moves to Review. It follows the board's Auto-review setting until you change it here"
          >
            <Switch
              size="sm"
              checked={effectiveOn}
              aria-label="Auto-review"
              onCheckedChange={(on) => change({ setting: "may", flag: "review", on })}
            />
          </SettingRow>
          <SettingRow
            name="Reviewer"
            info="The model that reviews this task: a tier, a custom model or a provider's model. Inherit follows the project, then the board"
            below={problem ? <WarningLine>{problem}</WarningLine> : null}
          >
            <ReviewModelPicker task={task} onChange={(model) => change({ setting: "reviewModel", model })} />
          </SettingRow>
        </>
      ) : null}
    </TaskSection>
  );
}

const SEVERITY: Record<ReviewFinding["severity"], { label: string; icon: ReactNode; tone: RowTone; ink: string }> = {
  blocking: { label: "Blocking", icon: <OctagonAlertIcon />, tone: "error", ink: "text-destructive-foreground" },
  major: { label: "Major", icon: <TriangleAlertIcon />, tone: "warning", ink: "text-warning-foreground" },
  minor: { label: "Minor", icon: <InfoIcon />, tone: "muted", ink: "" },
  nit: { label: "Nit", icon: <InfoIcon />, tone: "muted", ink: "" },
};

function Findings({ taskId, findings }: { taskId: string; findings: ReadonlyArray<ReviewFinding> }) {
  return (
    <ul>
      {findings.map((f) => (
        <li key={f.id}>
          <Finding taskId={taskId} finding={f} />
        </li>
      ))}
    </ul>
  );
}

/** The finding in words first; how bad it is, its number and its place are the line about it. */
function Finding({ taskId, finding }: { taskId: string; finding: ReviewFinding }) {
  const { mutate: resolve } = useResolveFinding();
  const isOpen = finding.status === "open";
  const [expanded, setExpanded] = useState(isOpen);
  const [declining, setDeclining] = useState(false);
  const severity = SEVERITY[finding.severity];
  const set = (status: ReviewFinding["status"], note?: string) =>
    resolve({ taskId, finding: finding.id, status, ...(note ? { note } : {}) });
  const about = [finding.label, findingLocation(finding)].filter(Boolean).join(" · ");
  return (
    <OneRow
      icon={isOpen ? severity.icon : finding.status === "fixed" ? <CheckIcon /> : <XIcon />}
      tone={isOpen ? severity.tone : "muted"}
      name={<span className={isOpen ? undefined : "text-muted-foreground"}>{finding.title}</span>}
      detail={
        <>
          {isOpen ? null : `${STATUS_LABEL[finding.status]} · `}
          <span className={isOpen ? severity.ink : undefined}>{severity.label}</span> · {about}
        </>
      }
      expanded={expanded}
      target={{ onClick: () => setExpanded(!expanded) }}
    >
      {declining ? (
        <EditingControls>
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
        </EditingControls>
      ) : null}
      {expanded ? (
        <div className="space-y-1.5 pt-0.5">
          {finding.body ? <Markdown size="sm">{finding.body}</Markdown> : null}
          {finding.suggestion ? <Markdown size="sm">{`Suggestion: ${finding.suggestion}`}</Markdown> : null}
          {finding.resolutionNote ? (
            <Markdown size="sm">{`${STATUS_LABEL[finding.status]}${finding.resolvedBy ? ` by ${finding.resolvedBy}` : ""}: ${finding.resolutionNote}`}</Markdown>
          ) : null}
        </div>
      ) : null}
      {/* An open finding's are always there, as the way on; a settled one's Reopen is with what it says. */}
      {declining || !(isOpen || expanded) ? null : (
        <EditingControls>
          <div className="-ms-2 flex gap-0.5 pt-1">
            {isOpen ? (
              <>
                <Button size="xs" variant="ghost-muted" onClick={() => set("fixed")}>
                  <CheckIcon />
                  Mark fixed
                </Button>
                <Button size="xs" variant="ghost-muted" onClick={() => setDeclining(true)}>
                  <XIcon />
                  Won&apos;t fix…
                </Button>
              </>
            ) : (
              <Button size="xs" variant="ghost-muted" onClick={() => set("open")}>
                <RotateCcwIcon />
                Reopen
              </Button>
            )}
          </div>
        </EditingControls>
      )}
    </OneRow>
  );
}
