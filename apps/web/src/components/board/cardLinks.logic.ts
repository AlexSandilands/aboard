import {
  isRunningSession,
  isWaitingSession,
  prRowSlot,
  type PrRowSlot,
  type TaskLink,
  type TaskSummary,
} from "@repo/contracts";
import { groupLinks, isActiveThread } from "~/components/task/links.logic";
import { isSettledSession } from "~/components/sessions/sessions.logic";

export type ActivityLink = Extract<TaskLink, { kind: "t3_thread" | "agent_session" }>;

/** Asking the user something. A failed thread isn't: once the task was restarted, the new thread is the one to open. */
export const isWaiting = (link: ActivityLink): boolean =>
  link.kind === "t3_thread"
    ? link.snapshot?.status === "input" || link.snapshot?.status === "approval"
    : isWaitingSession(link.snapshot?.status);

/** When something last happened in it, or when it was linked while its snapshot doesn't say. */
function activityMs(link: ActivityLink): number {
  const ended = link.kind === "agent_session" ? link.snapshot?.endedAt : null;
  const ms = Date.parse(ended ?? link.snapshot?.lastActivityAt ?? link.createdAt);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Waiting for the user, then live, then sessions that have stopped (still worth a click: they can be resumed). A session's
 * snapshot has no time of its last activity, so one at work comes before an idle or unknown one that was linked later.
 * "running" counts as at work: it is all that is known of an open session whose turns can't be read.
 */
function rank(link: ActivityLink): number {
  if (isWaiting(link)) return 0;
  const status = link.snapshot?.status;
  if (link.kind === "t3_thread" || status === "busy" || status === "running") return 1;
  return isSettledSession(link.snapshot) ? 3 : 2;
}

/**
 * A task's threads and sessions worth jumping to, the first being the one to show when there is room for one: those
 * waiting for the user, then the most recently active. Settled and archived threads stay in the panel only. On a task
 * with a thread, so does every session not known to be open outside T3 Code:
 *
 * - The Claude sessions the panel folds into a thread, and a Codex one T3 Code holds (`inApp`): the thread runs them
 *   underneath, so they would show twice.
 * - Unknown ones: Codex in T3 Code links its own session too, and on Windows, or
 *   when it couldn't be read, nothing tells whose it is.
 * - Stopped ones: the thread is the way back in, and Sail's finished runs would otherwise stay on every card.
 */
export function activityLinks(links: ReadonlyArray<TaskLink>): ActivityLink[] {
  const hasThread = links.some((link) => link.kind === "t3_thread");
  return groupLinks(links)
    .sessionRows.filter((link) =>
      link.kind === "t3_thread"
        ? isActiveThread(link.snapshot)
        : !hasThread || (isRunningSession(link.snapshot?.status) && !link.snapshot?.inApp),
    )
    .toSorted((a, b) => rank(a) - rank(b) || activityMs(b) - activityMs(a));
}

/** Links shown on a card: every PR, and one thread or session. The panel lists them all. */
export function cardLinks(links: ReadonlyArray<TaskLink>): TaskLink[] {
  return [...links.filter((link) => link.kind === "pr"), ...activityLinks(links).slice(0, 1)];
}

export type PrLink = Extract<TaskLink, { kind: "pr" }>;

/** Whether "Fix in →" can work on a PR of the task: an epic's sessions start from its tasks. */
export const canFixPr = (task: Pick<TaskSummary, "kind" | "archivedAt">, link: PrLink): boolean =>
  !!link.ref && task.kind !== "epic" && task.archivedAt === null;

/**
 * The action a card offers of a PR's slot: Merge only where the user has it on cards (Settings › General › Board). Fix in
 * and what Sail is doing always show.
 */
export const cardPrAction = (slot: Pick<PrRowSlot, "primary">, showMerge: boolean): PrRowSlot["primary"] =>
  slot.primary?.kind === "merge" && !showMerge ? null : slot.primary;

/** The PRs that offer Merge or Fix, which stay on the card when its pull requests are taken off it. */
export const prsWithAction = (
  task: Pick<TaskSummary, "kind" | "archivedAt" | "status" | "links">,
  showMerge: boolean,
): PrLink[] =>
  task.links.filter((link): link is PrLink => {
    if (link.kind !== "pr") return false;
    // What Sail is doing changes which action it is, not whether there is one.
    const canFix = canFixPr(task, link);
    const slot = prRowSlot({ taskStatus: task.status, snapshot: link.snapshot, canFix, sail: null });
    return cardPrAction(slot, showMerge) !== null;
  });

/** Rem taken by a thread's or session's chip, and by the "+N" button, in an epic's header; both have fixed widths. An icon
 * with its status dot fills it. */
export const EPIC_CHIP_REM = 2.25;
/** Rem between them. */
export const EPIC_CHIP_GAP_REM = 0.25;

/** The width (rem) that `count` chips, or chips and the "+N", take side by side. */
export const chipsWidthRem = (count: number): number =>
  count === 0 ? 0 : count * EPIC_CHIP_REM + (count - 1) * EPIC_CHIP_GAP_REM;

/** How many of `total` chips fit in `widthRem`, leaving a place for the "+N" when some don't. */
export function fittingChips(total: number, widthRem: number): number {
  // Sub-pixel layout can report a hair less than the width asked for.
  const places = Math.floor((widthRem + EPIC_CHIP_GAP_REM + 0.01) / (EPIC_CHIP_REM + EPIC_CHIP_GAP_REM));
  return total <= places ? total : Math.max(0, places - 1);
}
