import { existsSync } from "node:fs";
import {
  taskNumberValue,
  taskLabel,
  BOARD_ACTOR,
  BOARD_REVIEWER,
  implementingThread,
  isUnapproved,
  REVIEW_DONE_NEXT,
  reviewBase,
  reviewFixInstructions,
  reviewIsDone,
  reviewLoopInstructions,
  taskTarget,
  MACHINE_IMAGE_PREFIX,
  REVIEW_IMAGES_MAX_BYTES,
  type CliEffort,
  type ReviewImage,
  type TaskSummary,
} from "@repo/contracts";
import type { ReviewRecord } from "../db/repos/reviews.ts";
import { AppError } from "../errors.ts";
import { renderTaskDetail } from "../mcp/format.ts";
import type { Services } from "../services/types.ts";
import { messageOf } from "./util.ts";
import { headlessPrompt, type HeadlessJob, type HeadlessReview } from "./agents/headlessReview.ts";
import type { T3Integration, ThreadLink } from "./t3/t3.ts";
import type { Logger } from "./util.ts";
import { track } from "./loopMonitor.ts";

/** How long a nudged thread (or a round the user opened and a thread then took) gets before the next fallback. */
export const REVIEW_GRACE_MS = 10 * 60_000;
/** How long a round an agent opened gets, from the task's last activity: its reviewer reports only at the end. */
export const AGENT_REVIEW_GRACE_MS = 30 * 60_000;
export const REVIEW_WATCHDOG_INTERVAL_MS = 30_000;

/** Thread states where the agent is busy (or waiting on the user), so its review may still come. */
const BUSY = new Set(["working", "input", "approval"]);

/**
 * The folder a task's change is in on a runner: where its newest session that ran on this machine worked, when that
 * folder is still there (its run's worktree). A session linked on the board names a folder of the board's machine,
 * whatever happens to exist at that path here, so only this machine's own count.
 */
export function machineWorktreeOf(
  task: Pick<TaskSummary, "links">,
  instanceId: string,
  exists: (path: string) => boolean = existsSync,
): string | null {
  return (
    task.links
      .filter((l) => l.kind === "agent_session")
      .filter((l) => l.ref.machine?.id === instanceId)
      .map((l) => l.ref.cwd)
      .findLast((cwd) => exists(cwd)) ?? null
  );
}

/** What a board review runs with, wherever it runs: the folder and the CLI are where it runs. */
export type MachineReviewJob = Required<Pick<HeadlessJob, "provider" | "model" | "prompt">> & {
  effort: CliEffort | null;
};

export interface ReviewFallbacks {
  /** One pass over pending rounds; resolves when any nudge is sent (not when a headless review ends). */
  tick(): Promise<void>;
  /** Resolves when the headless review in flight, if any, has finished. */
  idle(): Promise<void>;
  start(): void;
  stop(): void;
}

type ListedImage = { id: string; filename: string; size: number; path: string };

/**
 * The task's images that go to its machine with a review, in order, up to `REVIEW_IMAGES_MAX_BYTES`: `listed` names
 * each as the machine will (`<MACHINE_IMAGE_PREFIX><id>`), and `leftOut` the ones there was no room for.
 */
function imagesToSend(
  s: Services,
  own: readonly ListedImage[],
  maxBytes: number,
): { images: ReviewImage[]; listed: ListedImage[]; leftOut: string[] } {
  const images: ReviewImage[] = [];
  const listed: ListedImage[] = [];
  const leftOut: string[] = [];
  let total = 0;
  for (const image of own) {
    let read: ReturnType<Services["attachments"]["read"]>;
    try {
      read = s.attachments.read(image.id);
    } catch {
      // Its file is gone: nothing to show.
      continue;
    }
    if (total + read.bytes.length > maxBytes) {
      leftOut.push(image.filename);
      continue;
    }
    total += read.bytes.length;
    images.push({
      id: image.id,
      filename: image.filename,
      mime: read.attachment.mime,
      data: read.bytes.toString("base64"),
    });
    listed.push({ ...image, path: `${MACHINE_IMAGE_PREFIX}${image.id}` });
  }
  return { images, listed, leftOut };
}

/** Said in the task text of a review on a machine whose images didn't all fit in what is sent there. */
const leftOutLine = (names: readonly string[]): string =>
  `Left out of this review, as the task's images together are too large to send to the machine it runs on: ${names.join(", ")}. Review without them.`;

/**
 * Picks up review rounds no agent ran: first asks the task's T3 thread to run the loop, then (if enabled)
 * reviews with the board's own headless reviewer on the task's machine, else marks the round stalled so the card asks
 * for help. Rounds the user opened (a card dragged to Review, Run local review) skip the first wait.
 */
export function createReviewFallbacks(deps: {
  services: () => Services;
  t3: Pick<T3Integration, "sendToThread">;
  /**
   * Runs the board review of a task on the machine that holds it, in its worktree there (ADR 0042), with its images.
   * The prompt and model are Cortex's; the machine's own CLI runs it.
   */
  reviewOn: (
    machineId: string,
    task: TaskSummary,
    job: MachineReviewJob,
    round: { id: string; images: ReviewImage[] },
  ) => Promise<HeadlessReview>;
  /** The most of a task's images, in bytes, sent with a review on a machine (`REVIEW_IMAGES_MAX_BYTES`). */
  imagesMaxBytes?: number;
  now?: () => number;
  graceMs?: number;
  agentGraceMs?: number;
  log?: Logger;
}): ReviewFallbacks {
  const now = deps.now ?? Date.now;
  const grace = deps.graceMs ?? REVIEW_GRACE_MS;
  const agentGrace = deps.agentGraceMs ?? AGENT_REVIEW_GRACE_MS;
  const log = deps.log ?? console;
  let headless: Promise<void> | null = null;
  /** Rounds a restart put back to pending from running: a board review of each was under way. */
  const resumed = new Set<string>();
  let ticking: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;

  /** Whether the round is still waiting for a reviewer: an agent may have submitted since the pass began. */
  const stillPending = (round: ReviewRecord): boolean =>
    deps
      .services()
      .reviews.list(round.taskId)
      .find((r) => r.id === round.id)?.status === "pending";

  const nudge = async (round: ReviewRecord, task: TaskSummary, thread: ThreadLink): Promise<boolean> => {
    const s = deps.services();
    const text = reviewLoopInstructions({
      task,
      round: round.round,
      cycleRound: task.review?.round ?? 1,
      maxRounds: s.settings.get().reviewMaxRounds,
      skill: s.reviews.briefSkillFor(task.id),
      modelLine: s.reviews.modelLineFor(task.id),
    });
    try {
      // Stable per round, so a retry after a lost reply doesn't post twice.
      await deps.t3.sendToThread(thread, text, `review-${round.id}-nudge`);
      s.reviews.markNudged(round.id, BOARD_REVIEWER);
      return true;
    } catch (error) {
      log.warn(`[review] couldn't nudge the T3 thread of ${taskLabel(task)}: ${messageOf(error)}`);
      return false;
    }
  };

  const reviewHeadless = async (round: ReviewRecord, task: TaskSummary, thread: ThreadLink | null) => {
    const s = deps.services();
    // Claim the round only if nobody reviewed it in the meantime.
    if (!s.reviews.setRoundStatus(round.id, "running", { actor: BOARD_REVIEWER, from: ["pending"] })) return;
    try {
      const project = s.projects.get(task.projectId);
      const settings = s.settings.get();
      const resolved = s.reviews.boardReviewerModel(task.id);
      // No provider that can run it: the round stalls with the reason, rather than running something else.
      if (!resolved.ok) throw new Error(resolved.reason);
      // The change is in the task's worktree on the machine that holds it: Cortex has no folder to review in.
      const there = task.hold?.machineId;
      // Unreachable: Cortex opens no round for a task on no machine (needsRunner).
      if (!there) throw new Error(`${taskLabel(task)} isn't on a machine to review it in`);
      // The task's screenshots (pasted into its text, or attached to its steps' notes) are in Cortex's data dir, which
      // the machine can't read: they go with the review, named in the prompt as the machine then names them.
      const sent = imagesToSend(s, s.attachments.forTask(task.id), deps.imagesMaxBytes ?? REVIEW_IMAGES_MAX_BYTES);
      const images = sent.listed;
      const taskText = renderTaskDetail(s.tasks.detail(task.id), project, {
        logbook: 0,
        ticketSystems: settings.ticketSystems,
        images,
      });
      const job: MachineReviewJob = {
        provider: resolved.provider,
        model: resolved.model,
        effort: resolved.effort ?? null,
        prompt: headlessPrompt({
          taskNumber: taskNumberValue(task),
          round: round.round,
          taskText: sent.leftOut.length
            ? `${taskText}
${leftOutLine(sent.leftOut)}`
            : taskText,
          skill: s.reviews.briefSkillFor(task.id),
          // As it is now, which is what the claim just compared with the round.
          baseRef: reviewBase(s.tasks.summary(task.id)),
          hasImages: images.length > 0,
        }),
      };
      // Where the task was when this was sent (fleet.md#the-dispatch-fence). The generation moves on when the task is
      // placed elsewhere or taken back; its fence count also moves when the send catches it up with the machine's, which
      // is no move, and a stop is reviewOn's to answer (it fails, so the round fails).
      const generation = s.holds.generation(task.id);
      const moved = () => {
        const holds = deps.services().holds;
        return holds.generation(task.id) !== generation || holds.get(task.id)?.machineId !== there;
      };
      // What it reviewed, or gave up when told to stop, is the former machine's work, not the task's now. The round goes
      // back in the queue for the machine that holds it now.
      const requeue = () =>
        s.reviews.setRoundStatus(round.id, "pending", {
          actor: BOARD_REVIEWER,
          error: "The task moved to another machine mid-review",
          from: ["running"],
        });
      let result: Awaited<ReturnType<typeof deps.reviewOn>>;
      try {
        result = await deps.reviewOn(there, task, job, { id: round.id, images: sent.images });
      } catch (error) {
        if (!moved()) throw error;
        requeue();
        return;
      }
      if (moved()) {
        requeue();
        return;
      }
      // The answer was the task's: the dispatch has settled its fence count, so a stop from here on moves it.
      const stoppedBefore = deps.services().holds.stoppedFence(task.id);
      // The reviewer keeps no session, so its own output is the only record of what it used.
      await s.usage.recordRun({
        harness: resolved.provider,
        sessionId: null,
        runId: `review-${task.id}-${round.round}`,
        taskId: task.id,
        purpose: "review",
        model: resolved.model,
        usage: result.usage ?? [],
        costUsd: result.costUsd,
        at: new Date().toISOString(),
      });
      const cost = result.costUsd === null ? "" : ` (board review, $${result.costUsd.toFixed(2)})`;
      // Read again after the last await, immediately before the submit: a move or a stop while the usage was recorded.
      if (moved()) {
        requeue();
        return;
      }
      if (deps.services().holds.stoppedFence(task.id) !== stoppedBefore)
        throw new Error(`${taskLabel(task)} was stopped`);
      try {
        s.reviews.submit(
          task.id,
          {
            round: round.round,
            summary: `${result.summary}${cost}`,
            findings: result.findings,
            ...(result.headSha ? { headSha: result.headSha } : {}),
          },
          BOARD_REVIEWER,
        );
      } catch (error) {
        // An agent's reviewer submitted while this one ran: its review stands, this one is dropped.
        if (error instanceof AppError && error.code === "CONFLICT") return;
        throw error;
      }
      // Nobody is looping on this round, so tell the thread's agent what to do next, if there is one: fix
      // the findings, or, when the loop is over, open the PR (the idle agent would never read the board).
      if (!thread) return;
      const after = s.tasks.summary(task.id);
      let text: string | null = null;
      let key = `review-${round.id}-fix`;
      // Judged on everything open, not just this round: a gating finding left from an earlier round still needs fixing.
      if (after.review && after.review.open.blocking + after.review.open.major > 0) {
        text = reviewFixInstructions({
          task,
          round: round.round,
          cycleRound: after.review?.round ?? 1,
          maxRounds: settings.reviewMaxRounds,
        });
      } else if (reviewIsDone(after.review) && !after.links.some((l) => l.kind === "pr")) {
        text = `Review round ${round.round} of task ${taskLabel(task)} "${task.title}" came back clean. ${REVIEW_DONE_NEXT}`;
        key = `review-${round.id}-done`;
      }
      if (text) {
        await deps.t3.sendToThread(thread, text, key).catch((error: unknown) => {
          log.warn(`[review] couldn't send to the T3 thread of ${taskLabel(task)}: ${messageOf(error)}`);
        });
      }
    } catch (error) {
      s.reviews.setRoundStatus(round.id, "failed", {
        actor: BOARD_REVIEWER,
        error: messageOf(error),
        from: ["running"],
      });
    }
  };

  const consider = async (round: ReviewRecord): Promise<void> => {
    const s = deps.services();
    const task = s.tasks.summary(round.taskId);
    // A task turned manual while a round was pending has no change, and no agent, to chase.
    if (task.status !== "review" || task.archivedAt || task.manual) return;
    // No agent is started on it, or sent back to it, before the owner has approved it: the round waits for that.
    if (isUnapproved(task)) return;
    // Its machine starts nothing until its server has restarted (ADRs 0057, 0058).
    if (task.hold && s.fleet.heldForUpdate(task.hold.machineId)) return;
    // Issued for another branch than the task goes into now, and its reviewer may be at work: a new round takes its
    // place, whose own id also starts a machine's review anew instead of joining the old one.
    if ((round.targetBranch ?? null) !== taskTarget(task).branch) {
      resumed.delete(round.id);
      s.reviews.openRound(task.id, { trigger: "manual", actor: BOARD_ACTOR });
      return;
    }
    const thread = implementingThread(task);
    // A board review a restart cut short goes again at once: a machine may still be running it, and a resend it gets
    // while the review is going joins it, where one after the grace would pay for a second (local-review.md).
    if (resumed.has(round.id) && s.settings.get().headlessReviewEnabled) {
      // One board review at a time: it stays first in line for the next tick.
      if (headless) return;
      resumed.delete(round.id);
      headless = reviewHeadless(round, task, thread).finally(() => {
        headless = null;
      });
      return;
    }
    if (thread?.snapshot && BUSY.has(thread.snapshot.status)) return;
    const userAsked = round.openedBy === "user" && !round.nudgedAt;
    if (!userAsked) {
      // An agent's reviewer only reports when it submits, so give it longer, and count any activity on the
      // task (the implementer updating steps, notes) as a sign the loop is still going.
      const since = Math.max(Date.parse(round.nudgedAt ?? round.updatedAt), Date.parse(task.updatedAt));
      const wait = round.openedBy === "user" || round.nudgedAt ? grace : agentGrace;
      if (now() - since < wait) return;
    }
    if (!round.nudgedAt && thread && stillPending(round) && (await nudge(round, task, thread))) return;
    if (s.settings.get().headlessReviewEnabled) {
      // One board review at a time; the rest wait for the next tick.
      headless ??= reviewHeadless(round, task, thread).finally(() => {
        headless = null;
      });
      return;
    }
    s.reviews.setRoundStatus(round.id, "stalled", {
      actor: BOARD_REVIEWER,
      error: thread ? "The task's T3 thread didn't run the review" : "No agent ran the review",
      from: ["pending"],
    });
  };

  const pass = async (): Promise<void> => {
    for (const round of deps.services().reviews.roundsWithStatus("pending")) {
      await consider(round).catch((error: unknown) => {
        log.warn(`[review] fallback for round ${round.round} failed: ${messageOf(error)}`);
      });
    }
  };

  const tick = (): Promise<void> => {
    // Cleared in .finally, never inside the pass: a pass with nothing to await settles synchronously, and a
    // `finally` there would run before this assignment and leave every later tick returning the stale promise.
    ticking ??= pass().finally(() => {
      ticking = null;
    });
    return ticking;
  };

  return {
    tick,
    idle: () => headless ?? Promise.resolve(),
    start() {
      // A board review interrupted by a restart left its round running; let the chain pick it up again.
      const s = deps.services();
      for (const round of s.reviews.roundsWithStatus("running")) {
        resumed.add(round.id);
        s.reviews.setRoundStatus(round.id, "pending", {
          actor: BOARD_REVIEWER,
          error: "The board restarted mid-review",
          from: ["running"],
        });
      }
      timer ??= setInterval(() => void track("review watchdog", tick), REVIEW_WATCHDOG_INTERVAL_MS);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
