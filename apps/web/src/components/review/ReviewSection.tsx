import { canRetryRun, type AppSettings, type TaskDetail, type TaskReview } from "@repo/contracts";
import { CopyIcon, PlayIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Markdown } from "~/components/markdown/Markdown";
import { pausedForRun } from "~/components/sail/health.logic";
import { LinkedText } from "~/components/shared/LinkedText";
import {
  IN_LINE,
  OneRow,
  PartHeading,
  ROW_TONE,
  SettingRow,
  WarningLine,
  type RowTone,
} from "~/components/shared/OneRow";
import { automationUpdate, mayState, type AutomationChange } from "~/components/task/automation.logic";
import { copyPrompt } from "~/components/task/InlineInput";
import { ReviewModelPicker, useBoardReviewerProblem } from "~/components/task/SailFlags";
import { SignOffLine } from "~/components/task/SignOff";
import { sectionAttention } from "~/components/task/sections.logic";
import { signOffAsks } from "~/components/task/signOff.logic";
import { TaskSection } from "~/components/task/TaskSection";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { formatElapsedDurationLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import { fetchReviewPrompt, useStartReview, useUpdateTask, withLoadingToast } from "~/state/mutations";
import { TASK_RUNS_LIMIT, useSailOverview, useSailRuns, useSettingsSelect } from "~/state/queries";
import { Findings } from "./Findings";
import { PrReviews, ROUND_ICON } from "./PrReviews";
import { notReviewedText, reviewControls } from "./review.logic";
import {
  carriedText,
  flaggedReview,
  isCurrent,
  prName,
  reviewRounds,
  roundDetail,
  roundName,
  roundNeedsYou,
  roundState,
  roundTime,
  roundTitle,
  summaryRound,
  type ReviewRound,
} from "./rounds.logic";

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
 * Every review of the task's work: the local rounds, and Sail's of its pull requests. What waits for the user is first,
 * then the newest round of either kind, the findings still open from earlier ones, those rounds folded, and the two
 * settings of local review, which are touched once. Run local review shows while a machine holds the task, where the
 * reviewer works.
 */
export function ReviewSection({ task }: { task: TaskDetail }) {
  const globalReview = useSettingsSelect(autoReviewOf) ?? false;
  const { mutate: startReview, isPending: starting } = useStartReview();
  const { mutate: updateTask } = useUpdateTask();
  const loaded = useSailRuns({ taskId: task.id });
  const runs = loaded.data ?? [];
  const autoPaused = useSailOverview().data?.autoPaused;
  const [unfolded, setUnfolded] = useState(false);
  const earlierId = useId();
  const controls = reviewControls(task);
  const problem = useBoardReviewerProblem(task);
  const effectiveOn = mayState(task, globalReview).review;
  const change = (next: AutomationChange) => updateTask({ id: task.id, ...automationUpdate(next, globalReview) });

  const rounds = reviewRounds(task, runs);
  const [top, ...earlier] = rounds;
  const asks = signOffAsks(task);
  const flagged = flaggedReview(runs, task.attention);
  const stillOpen = earlier.flatMap((r) =>
    r.kind === "local" ? r.review.findings.filter((f) => f.status === "open") : [],
  );
  const shown = unfolded ? earlier : earlier.filter((r) => roundNeedsYou(r, task.attention, flagged));
  const pr = (round: ReviewRound) => (round.kind === "pr" ? prName(round, rounds, task.links) : null);
  const body = (round: ReviewRound) =>
    round.kind === "local" ? (
      <LocalReview taskId={task.id} review={round.review} />
    ) : (
      <PrReviews
        round={round}
        current={isCurrent(round, task)}
        retryable={(run) => canRetryRun(run, runs) && !pausedForRun(autoPaused, run)}
      />
    );
  const reason = sectionAttention("review", task, { reviewFlagged: flagged !== null });
  const summed = summaryRound(rounds, reason, flagged);
  const state = summed ? roundState(summed, task) : null;
  // Beside the flag's icon the words take the flag's colour.
  const wordTone = (tone: RowTone) => (reason ? undefined : ROW_TONE[tone]);
  return (
    <TaskSection
      title="Reviews"
      summary={
        asks.length > 0 ? (
          <span className={wordTone("warning")}>Waiting for you</span>
        ) : summed && state ? (
          <span className="min-w-0 truncate">
            {summed.kind === "local" ? "Local" : "Pull request"} ·{" "}
            <span className={wordTone(state.tone)}>{state.word}</span>
          </span>
        ) : null
      }
      actions={
        <EditingControls>
          {controls.copyPrompt ? (
            <Button
              size={controls.runReview ? "icon-xs" : "xs"}
              variant="ghost-muted"
              aria-label="Copy prompt"
              title="Copy the local review loop prompt, to run it in an agent session on the machine with the task's checkout"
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
              title={`Open a new local review round; an agent or the board's reviewer on ${task.hold?.machineName ?? "the machine"} picks it up`}
              disabled={controls.runBusy}
              busy={starting}
              onClick={() => startReview(task.id)}
            >
              <PlayIcon />
              Run local review
            </Button>
          ) : null}
        </EditingControls>
      }
    >
      {asks.length > 0 ? (
        <div className={cn(IN_LINE, "space-y-1 pt-1")}>
          {asks.map((ask) => (
            <SignOffLine key={ask.linkId} taskId={task.id} ask={ask} named />
          ))}
        </div>
      ) : null}
      {top ? (
        <>
          <PartHeading
            first={asks.length === 0}
            title={roundTitle(top, pr(top), task.review)}
            end={<RoundEnd round={top} task={task} />}
          />
          {top.kind === "pr" && top.carried ? (
            <p className={cn(IN_LINE, "pb-1 text-xs text-muted-foreground")}>{carriedText(top.carried)}</p>
          ) : null}
          {body(top)}
        </>
      ) : loaded.data ? (
        <p className={cn(IN_LINE, "py-1 text-xs text-muted-foreground")}>
          {notReviewedText(effectiveOn, Boolean(task.hold))}
        </p>
      ) : loaded.isError ? null : (
        <p className={cn(IN_LINE, "py-1 text-xs text-muted-foreground")}>Loading reviews…</p>
      )}
      {loaded.isError && !loaded.data ? (
        <div className={cn(IN_LINE, "py-1")}>
          <WarningLine>Couldn't load Sail's reviews of the pull request</WarningLine>
        </div>
      ) : null}
      {stillOpen.length > 0 ? (
        <>
          <PartHeading title="Still open from earlier rounds" />
          <Findings taskId={task.id} findings={stillOpen} />
        </>
      ) : null}
      {earlier.length > 0 ? (
        <>
          <PartHeading
            title="Earlier rounds"
            count={earlier.length}
            open={unfolded}
            onToggle={() => setUnfolded(!unfolded)}
            controls={earlierId}
          />
          <ul id={earlierId}>
            {shown.map((round) => (
              <li key={round.id}>
                <EarlierRound round={round} name={roundName(round, pr(round))} task={task}>
                  {body(round)}
                </EarlierRound>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {runs.length >= TASK_RUNS_LIMIT ? (
        <p className={cn(IN_LINE, "py-1 text-xs text-muted-foreground")}>
          Only Sail's latest {TASK_RUNS_LIMIT} runs on this task are listed, so its first reviews may be missing.
        </p>
      ) : null}
      {controls.settings ? (
        <>
          <PartHeading title="Local review settings" />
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

/** How a round went, and when. */
function RoundEnd({ round, task }: { round: ReviewRound; task: TaskDetail }) {
  const state = roundState(round, task);
  const at = roundTime(round);
  return (
    <span className="shrink-0 whitespace-nowrap">
      <span className={ROW_TONE[state.tone]}>{state.word}</span>
      {" · "}
      <time dateTime={at} title={new Date(at).toLocaleString()} className="tabular-nums">
        {formatElapsedDurationLabel(at)}
      </time>
    </span>
  );
}

/** A round a later one replaced: one line, which opens to its reviewers or findings. */
function EarlierRound({
  round,
  name,
  task,
  children,
}: {
  round: ReviewRound;
  name: string;
  task: TaskDetail;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const state = roundState(round, task);
  return (
    <OneRow
      icon={ROUND_ICON[state.mark]}
      tone={state.tone}
      name={name}
      detail={roundDetail(round)}
      end={<RoundEnd round={round} task={task} />}
      expanded={open}
      target={{ onClick: () => setOpen(!open) }}
    >
      {open ? children : null}
    </OneRow>
  );
}

/** What a local round said: its summary, or why it has none, and its findings. */
function LocalReview({ taskId, review }: { taskId: string; review: TaskReview }) {
  return (
    <>
      <div className={cn(IN_LINE, "pb-1.5 empty:hidden")}>
        {review.summary ? <Markdown size="sm">{review.summary}</Markdown> : null}
        {review.error ? (
          <p className="text-sm text-destructive-foreground wrap-anywhere">
            <LinkedText>{review.error}</LinkedText>
          </p>
        ) : null}
        {review.findings.length === 0 && review.status === "submitted" ? (
          <p className="text-xs text-muted-foreground">No findings.</p>
        ) : null}
      </div>
      <Findings taskId={taskId} findings={review.findings} />
    </>
  );
}
