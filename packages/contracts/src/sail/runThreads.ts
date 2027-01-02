import { SAIL_START_PLANNED, SAIL_TASK_SESSIONS, type SailRun } from "./sail.ts";
import { customAutomationId } from "./customAutomations.ts";
import { SAIL_FIX_PRS } from "../reviews/prReview.ts";
import { prWaitsForLocalReview, reviewIsInProgress } from "../reviews/reviews.ts";
import type { TaskLink, TaskSummary } from "../schemas.ts";
import { taskLabel } from "../taskNumbers.ts";

// What the board can tell about a T3 thread or terminal session a Sail run handed work to. Such a run ends once
// its thread has started, its nudge was sent or its terminal opened, long before the agent is done, so automations
// (and the PR row's "Sail is fixing") read the thread's or session's snapshot instead.

/** T3 thread statuses that mean an agent is at work: `waiting` is idle with subagents or monitors still going. */
const BUSY_THREAD: ReadonlySet<string> = new Set(["working", "waiting", "input", "approval"]);
export const isThreadAtWork = (status: string): boolean => BUSY_THREAD.has(status);

/** The ones that keep a finished task's agent counted (`outForReview`): what is left of a `waiting` one watches its PR. */
const BUSY_OUT_FOR_REVIEW: ReadonlySet<string> = new Set(["working", "input", "approval"]);

/** The one T3 status that means the agent itself is working, rather than waiting on subagents, monitors or the user. */
const WORKING_THREAD: ReadonlySet<string> = new Set(["working"]);

/**
 * How long a thread counts as working without a snapshot (just started, T3's poll hasn't seen it) or with one the poll
 * hasn't refreshed (T3 is gone, or the thread was deleted). Every live poll refreshes the snapshots of the threads it
 * sees, so a stale one means the board can't see the thread any more.
 */
export const UNSEEN_MS = 10 * 60_000;

export type ThreadLink = Extract<TaskLink, { kind: "t3_thread" }>;

/**
 * Whether the T3 thread a finished run began (or nudged) is still working on it: busy, and not settled or archived. A
 * snapshot only counts as evidence when the live poll took it after the run ended: the launch-time poll sees a thread
 * that hasn't run yet ("idle"). Without one, or when the poll stopped refreshing it, the thread counts for ten minutes
 * from the run's end or the snapshot. `busy` narrows the statuses that count (Review PRs counts only `working`).
 */
export function t3RunWorking(
  task: Pick<TaskSummary, "links">,
  run: SailRun,
  at: number,
  busy: ReadonlySet<string> = BUSY_THREAD,
): boolean {
  if (run.status === "running" || run.runner !== "t3" || !run.threadUrl) return false;
  const thread = task.links.find((l): l is ThreadLink => l.kind === "t3_thread" && l.url === run.threadUrl);
  if (!thread) return false;
  const { snapshot } = thread;
  if (snapshot?.archived || snapshot?.settled) return false;
  const endedAt = run.finishedAt ?? run.updatedAt;
  const reported = snapshot && thread.syncedAt !== null && Date.parse(thread.syncedAt) >= Date.parse(endedAt);
  const seenAt = reported ? thread.syncedAt! : endedAt;
  if (at - Date.parse(seenAt) >= UNSEEN_MS) return false;
  return reported ? busy.has(snapshot.status) : true;
}

/**
 * Session statuses that mean an agent is at work. One that says no more than that it is running (Copilot CLI's, or a
 * Codex one whose log can't be read) counts until it is closed.
 */
const BUSY_SESSION: ReadonlySet<string> = new Set(["busy", "input", "approval", "running"]);

/**
 * Whether the agent a finished run handed the work to is still at it: its T3 thread (`t3RunWorking`). `working` counts
 * only an agent that is itself working, not one waiting on subagents, monitors or the user.
 */
export const runAgentWorking = (task: Pick<TaskSummary, "links">, run: SailRun, at: number, working = false): boolean =>
  t3RunWorking(task, run, at, working ? WORKING_THREAD : BUSY_THREAD);

/**
 * Whether the task's work is done and waits on others: it is in Review with an open pull request (a draft isn't out
 * yet), and no local round is going, whose reviewer the agent would be waiting for. `autoReview`: whether auto-review is on
 * for the task. Off, nobody opens the next round once its findings are fixed, so its agent waits for none.
 */
export const outForReview = (task: Pick<TaskSummary, "links" | "status" | "review">, autoReview: boolean): boolean =>
  task.status === "review" &&
  !reviewIsInProgress(task.review, autoReview) &&
  task.links.some((l) => l.kind === "pr" && l.snapshot?.state === "open");

/**
 * Whether the agent a finished run started takes one of the places for agents (Agents at once): it is still at work on
 * the task (`t3RunWorking`). Once the task is `reviewing` (`outForReview`), one that is idle beside a monitor or a
 * subagent only watches its PR, so it takes none; it does again when it goes on working or asks the user something.
 */
export const agentTakesPlace = (
  task: Pick<TaskSummary, "links">,
  run: SailRun,
  at: number,
  reviewing: boolean,
): boolean => t3RunWorking(task, run, at, reviewing ? BUSY_OUT_FOR_REVIEW : BUSY_THREAD);

/** Session statuses that say its agent is gone. */
const ENDED_SESSION: ReadonlySet<string> = new Set(["not_running", "finished", "failed"]);

/** A run that launched or messaged an agent, and when it ended: a word on the agent from before then is the launch's. */
export interface AgentHandoff {
  threadUrl: string | null;
  sessionId: string | null;
  endedAt: string;
}

/**
 * The agents linked to the task that may still be at work on it: the one rule for whether a new agent may start
 * beside them (Start planned's, docs/features/sail.md (Start planned tasks)). Every T3 thread and agent session linked
 * to it counts, however old and whoever started it, unless its latest word says that its turn is over:
 *
 * - A thread archived or settled, or read idle (or anything but busy).
 * - A session read as ended (`ENDED_SESSION`), or read idle at its prompt.
 * - A session that T3 Code runs and that says no more than that it is open goes by its thread (`unpairedSessions`): it
 *   stays open long after the conversation is over. One that says itself that it works or waits on the user (`input`,
 *   `approval`) counts, whatever the thread says. Claude Code's says no more than `running` while it waits, and its
 *   thread says so. The thread has to have been read as late as the session was, and after the session was linked and
 *   last given work: while T3 Code can't be asked, the thread's word is from before what the session does now.
 *
 * A word counts only from a read asked after the last run that launched or messaged the agent ended, as the poll at a
 * launch reads a thread that hasn't started yet as idle. A session's idle also has to be read a while after it was
 * linked (`JUST_STARTED_MS`), as a terminal is linked as it opens, before its first turn. Without such a word the agent
 * is unknown, and counts, as an unreadable one does. So does one whose machine was asked about it and couldn't say, as
 * while T3 Code can't be asked: its quiet word is from before then, so a thread's loses its time and a session becomes
 * unknown, which no thread speaks for (`links.readFailed`). A machine that is away isn't asked, so what it said last
 * stands however long ago it came. There is no window after which an unknown agent stops counting; settling, archiving
 * or unlinking it does.
 */
export function liveAgentLinks(task: Pick<TaskSummary, "links">, handoffs: readonly AgentHandoff[]): BusyLink[] {
  const lastHandoff = new Map<string, number>();
  const handedOver = (key: string, at: number) => lastHandoff.set(key, Math.max(at, lastHandoff.get(key) ?? -Infinity));
  for (const h of handoffs) {
    const at = Date.parse(h.endedAt);
    if (h.threadUrl) handedOver(h.threadUrl, at);
    if (h.sessionId) handedOver(sessionKey(h.sessionId), at);
  }
  /**
   * Whether `heard` was read after `of` was linked, and after the last run on it (`key`) ended. Asked for strictly
   * after: a word asked in the same millisecond the run ended may be from before its end.
   */
  const heardSince = (heard: BusyLink, of: BusyLink, startsBy: number, key: string) =>
    heard.syncedAt !== null &&
    Date.parse(heard.syncedAt) > Math.max(Date.parse(of.createdAt) + startsBy, lastHandoff.get(key) ?? -Infinity);
  const threadDone = (l: ThreadLink) =>
    Boolean(l.snapshot?.archived || l.snapshot?.settled) ||
    (l.snapshot !== null && heardSince(l, l, 0, l.url) && !BUSY_THREAD.has(l.snapshot.status));
  const sessionDone = (l: SessionLink) =>
    l.snapshot !== null &&
    (ENDED_SESSION.has(l.snapshot.status) ||
      (l.snapshot.status === "idle" && heardSince(l, l, JUST_STARTED_MS, sessionKey(l.ref.sessionId))));

  const threads = task.links.filter((l): l is ThreadLink => l.kind === "t3_thread");
  const open = task.links.filter(
    (l): l is SessionLink =>
      l.kind === "agent_session" && (l.snapshot?.status === "idle" || l.snapshot?.status === "running"),
  );
  // One with no `syncedAt` was stored by Cortex as its machine went, only where a thread already spoke for it
  // (`forgetMachineSessions`).
  const speaksFor = (l: SessionLink, thread: ThreadLink) =>
    isSurelyOf(l, thread) &&
    heardSince(thread, l, JUST_STARTED_MS, sessionKey(l.ref.sessionId)) &&
    (l.syncedAt === null || Date.parse(thread.syncedAt!) >= Date.parse(l.syncedAt));
  // Those known to be idle take their threads first, so that no thread speaks for one that isn't its own while it can
  // be of another. A paired one is left to its thread, which counts by itself when it isn't done.
  const byIdleFirst = open.toSorted((a, b) => Number(sessionDone(b)) - Number(sessionDone(a)));
  const alone = new Set(unpairedSessions(byIdleFirst, threads, speaksFor));
  return task.links.filter((l): l is BusyLink => {
    if (l.kind === "t3_thread") return !threadDone(l);
    if (l.kind !== "agent_session" || sessionDone(l)) return false;
    return alone.has(l.id) || !open.includes(l);
  });
}

/** How long a just-linked thread counts as busy before the live poll has read its status. */
export const JUST_STARTED_MS = 2 * 60_000;

/**
 * The T3 thread the board sends a task's messages to (review nudges, Fix PRs, Unstick, message_task_thread): the one
 * that did the work. Archived threads, follow-ups (what the user opened to ask about finished work) and threads that
 * plan several tasks never count, so a question asked in one isn't interrupted and no task's work goes to a chat about
 * all of them. Of the rest it takes the newest that is busy (a thread started since
 * then is the one working), else the newest on an open PR's branch, else the newest. Null when there is none: start
 * a new thread.
 */
export function implementingThread(task: Pick<TaskSummary, "links">, now = Date.now()): ThreadLink | null {
  const threads = task.links.filter(
    (l): l is ThreadLink => l.kind === "t3_thread" && !l.snapshot?.archived && l.role !== "followup" && !l.planning,
  );
  const branches = new Set<string>();
  for (const l of task.links) {
    if (l.kind === "pr" && (l.snapshot?.state === "open" || l.snapshot?.state === "draft") && l.snapshot.headRef) {
      branches.add(l.snapshot.headRef);
    }
  }
  const busy = (l: ThreadLink) =>
    l.snapshot
      ? !l.snapshot.settled && BUSY_THREAD.has(l.snapshot.status)
      : now - Date.parse(l.createdAt) < JUST_STARTED_MS;
  return (
    threads.findLast(busy) ??
    threads.findLast((l) => l.snapshot?.branch && branches.has(l.snapshot.branch)) ??
    threads.at(-1) ??
    null
  );
}

type BusyLink = Extract<TaskLink, { kind: "t3_thread" | "agent_session" }>;

/**
 * Whether a link is an agent at work on the task: a T3 thread that is busy (or linked too recently for the poll to have
 * read it), or an agent session the board reads as `busy`. A follow-up thread (the user asking about finished work) and
 * an archived or settled thread don't count; nor does an agent session's health, which reads an idle session as working.
 */
const isBusyLink = (l: TaskLink, now: number): l is BusyLink =>
  (l.kind === "t3_thread" &&
    l.role !== "followup" &&
    (l.snapshot
      ? !l.snapshot.settled && !l.snapshot.archived && BUSY_THREAD.has(l.snapshot.status)
      : now - Date.parse(l.createdAt) < JUST_STARTED_MS)) ||
  (l.kind === "agent_session" && l.snapshot?.status === "busy");

/** Every link on the task that is an agent at work on it (`isBusyLink`), oldest first. */
export const busyLinks = (task: Pick<TaskSummary, "links">, now = Date.now()): BusyLink[] =>
  task.links.filter((l): l is BusyLink => isBusyLink(l, now));

/**
 * Every link on the task whose agent isn't done, whoever started it and whatever for: what archiving a board would leave
 * without one. Beside `busyLinks`, follow-ups and sessions that wait on the user or only say they run count. A thread
 * here that the poll stopped refreshing doesn't: the board can't see it any more. A machine's is its latest word.
 */
export const linkedAgents = (task: Pick<TaskSummary, "links">, now = Date.now()): BusyLink[] =>
  task.links.filter((l): l is BusyLink => {
    if (l.kind !== "t3_thread" && l.kind !== "agent_session") return false;
    if (!l.snapshot) return now - Date.parse(l.createdAt) < JUST_STARTED_MS;
    if (l.kind === "agent_session") return BUSY_SESSION.has(l.snapshot.status);
    if (l.snapshot.settled || l.snapshot.archived || !BUSY_THREAD.has(l.snapshot.status)) return false;
    return Boolean(l.ref.machine) || (l.syncedAt !== null && now - Date.parse(l.syncedAt) < UNSEEN_MS);
  });

/** What names the agent of a run that is still going: its headless session, or the thread it is starting. */
export type RunAgent = Pick<SailRun, "sessionId" | "threadUrl">;

export interface MachineAgents {
  /** The tasks on the machine, on every board. */
  tasks: ReadonlyArray<Pick<TaskSummary, "links">>;
  /** The runs going there that the server knows the agent of. */
  runs: readonly RunAgent[];
  /** The headless agents the machine last said it has going, those of `runs` among them. */
  headless: number;
  /** The machine's instance id: a link on another one isn't an agent there. */
  machine: string;
}

export type SessionLink = Extract<TaskLink, { kind: "agent_session" }>;

/** Whether a session may be the agent of a thread: one the board doesn't know the CLI of may be any. */
const mayBeOf = (session: SessionLink, thread: ThreadLink): boolean =>
  !thread.snapshot?.harness || thread.snapshot.harness === session.ref.harness;

/** The same where a wrong guess would start a second agent: the thread's CLI has to be known. */
const isSurelyOf = (session: SessionLink, thread: ThreadLink): boolean =>
  thread.snapshot?.harness === session.ref.harness;

const sessionKey = (id: string) => `session:${id.toLowerCase()}`;

/**
 * The sessions left over once each thread is paired with one session at most, as many pairs as there can be. `mayBe`
 * has each session with the threads it may be of.
 */
function unpaired(mayBe: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  /** The session each thread is paired with. One that could be of several makes way for one that couldn't. */
  const paired = new Map<string, string>();
  const pair = (session: string, tried: Set<string>): boolean => {
    for (const thread of mayBe.get(session)!) {
      if (tried.has(thread)) continue;
      tried.add(thread);
      const other = paired.get(thread);
      if (other === undefined || pair(other, tried)) {
        paired.set(thread, session);
        return true;
      }
    }
    return false;
  };
  return [...mayBe.keys()].filter((session) => !pair(session, new Set()));
}

/**
 * The ids of a task's sessions that are agents of their own rather than what one of `threads` runs underneath. A
 * session in an app may be of a thread on its machine with its CLI (`isOf`), and each thread accounts for one session
 * at most, the first ones first.
 */
const unpairedSessions = (
  sessions: readonly SessionLink[],
  threads: readonly ThreadLink[],
  isOf: (session: SessionLink, thread: ThreadLink) => boolean,
): string[] =>
  unpaired(
    new Map(
      sessions.map((session) => [
        session.id,
        new Set(
          threads
            .filter((t) => session.snapshot?.inApp && linkMachineOf(t) === linkMachineOf(session) && isOf(session, t))
            .map((t) => t.id),
        ),
      ]),
    ),
  );

/** Whether any of a task's sessions is an agent of its own rather than what one of `threads` runs underneath. */
export const hasSessionBeside = (sessions: readonly SessionLink[], threads: readonly ThreadLink[]): boolean =>
  unpairedSessions(sessions, threads, mayBeOf).length > 0;

/**
 * How many agents are at work on a machine, however they run: its headless runs, and the T3 threads and CLI sessions
 * linked to its tasks (`linkedAgents`), whoever started them. Each counts once: a run's own session or thread is that
 * run, and one linked to several tasks is one.
 *
 * An agent in T3 Code links its own session beside its thread. The two are paired by task and CLI, a thread with one
 * session at most, and a pair is one agent. A session in an app that only says it is open (a Codex one whose log can't be
 * read, for as long as T3 Code has its thread loaded) is no word of its own on work, so it may be paired with a thread that isn't at work too,
 * and that pair is none. One left without a thread counts.
 */
export function countAgents({ tasks, runs, headless, machine }: MachineAgents, now = Date.now()): number {
  const known = runs.filter((r) => r.sessionId !== null || r.threadUrl !== null);
  const ofRuns = new Set(
    known.flatMap((r) => [...(r.sessionId ? [sessionKey(r.sessionId)] : []), ...(r.threadUrl ? [r.threadUrl] : [])]),
  );
  const threads = new Set<string>();
  /** Each session, with the threads it may be of: it counts unless it is paired with one. */
  const sessions = new Map<string, Set<string>>();
  for (const task of tasks) {
    const here = task.links.filter((l) => linkMachineOf(l) === machine);
    const working = linkedAgents({ links: here }, now);
    const live = working.filter((l): l is ThreadLink => l.kind === "t3_thread");
    for (const thread of live) threads.add(thread.url);
    /** The threads whose status is known, at work or not. */
    const read = here.filter((l): l is ThreadLink => l.kind === "t3_thread" && l.snapshot !== null);
    for (const link of working) {
      if (link.kind !== "agent_session") continue;
      const key = sessionKey(link.ref.sessionId);
      if (ofRuns.has(key)) continue;
      const mayBe = sessions.get(key) ?? new Set<string>();
      sessions.set(key, mayBe);
      // One just linked hasn't said yet whether it is in an app.
      if (link.snapshot?.inApp === false) continue;
      const candidates = link.snapshot?.status === "running" ? [...live, ...read] : live;
      for (const thread of candidates) if (mayBeOf(link, thread)) mayBe.add(thread.url);
    }
  }

  const alone = unpaired(sessions).length;
  // A run that has just started isn't in what the machine last said yet.
  return Math.max(headless, known.length) + [...threads].filter((url) => !ofRuns.has(url)).length + alone;
}

/**
 * The links that say the task's agent is about to change its code: a `busyLinks` entry whose T3 thread is `working`
 * (or just linked, unread) on a snapshot the live poll still refreshes. An agent waiting on subagents, a monitor (CI,
 * say) or the user isn't, and may well be waiting on the PR's review itself; a snapshot the poll stopped refreshing
 * means the board can't see the thread any more.
 */
const workingLinks = (task: Pick<TaskSummary, "links">, now: number): BusyLink[] =>
  busyLinks(task, now).filter(
    (l) =>
      l.kind !== "t3_thread" ||
      !l.snapshot ||
      (WORKING_THREAD.has(l.snapshot.status) && l.syncedAt !== null && now - Date.parse(l.syncedAt) < UNSEEN_MS),
  );

/**
 * What is at work on the task now, so a new session shouldn't start: its newest busy T3 thread (or one linked too
 * recently for the poll to have read it), or a linked agent session that is busy. A follow-up thread (the user asking
 * about finished work) and an archived or settled thread don't count. Null when nothing is.
 */
export function agentAtWorkOn(
  task: Pick<TaskSummary, "links">,
  now = Date.now(),
  /**
   * Only links on this machine (an instance id, or null for the board's own): where the task's code is. A session left
   * on a machine the task has moved from isn't its agent any more, and nothing refreshes its status.
   */
  at?: string | null,
): BusyLink | null {
  return (
    task.links.findLast((l): l is BusyLink => isBusyLink(l, now) && (at === undefined || linkMachineOf(l) === at)) ??
    null
  );
}

/** The machine a session or thread link lives on (its instance id), or null for the board's own. */
export function linkMachineOf(link: TaskLink): string | null {
  return link.kind === "agent_session" || link.kind === "t3_thread" ? (link.ref.machine?.id ?? null) : null;
}

/**
 * Whether a started task's session or thread is linked on another machine than the one with the task's code now
 * (`codeAt`: an instance id, null for the board's own): the task moved since, so resuming it there would write
 * code where the task no longer is. Before a task starts, planning sessions run where the user starts them; once it
 * is finished, its sessions only answer questions.
 */
export function leftBehind(
  task: Pick<TaskSummary, "status"> & Partial<Pick<TaskSummary, "archivedAt">>,
  link: TaskLink,
  codeAt: string | null,
): boolean {
  if (task.status === "backlog" || task.status === "planned") return false;
  // A finished task's sessions are for asking about the work, which writes no code: they open where they ran.
  if (task.status === "done" || task.archivedAt) return false;
  if (link.kind !== "agent_session" && link.kind !== "t3_thread") return false;
  return linkMachineOf(link) !== codeAt;
}

/** Why a session `leftBehind` can't be opened again: the task moved since, or had started elsewhere when it ran. */
export const leftBehindReason = (
  task: Pick<TaskSummary, "number"> & Partial<Pick<TaskSummary, "numberPrefix">>,
  ranOn: string | undefined,
): string =>
  `This session ran on ${ranOn ?? "this machine"}, and ${taskLabel(task)} has started and isn't there. Start a new session on it from the hand-off menu.`;

/** How long Review PRs leaves a PR after its head moved, so a run of pushes settles before it is reviewed. */
export const PR_SETTLE_MS = 2 * 60_000;

/**
 * How long the task's agent being at work holds Review PRs back, from the later of the latest local round's submission
 * and the PR's head move: a session left busy (or a thread the board can't read) doesn't block reviews for ever.
 */
export const AGENT_WAIT_CEILING_MS = 45 * 60_000;

/** The automations whose runs put an agent to work on the task's code. Custom automations' runs count too. */
const AGENT_RUNS: ReadonlySet<string> = new Set([SAIL_START_PLANNED, SAIL_FIX_PRS, SAIL_TASK_SESSIONS]);

const isAgentRun = (run: SailRun) =>
  !run.dryRun && (AGENT_RUNS.has(run.automation) || customAutomationId(run.automation) !== null);

export interface PrAgentWaitInput {
  task: Pick<TaskSummary, "links" | "status" | "review">;
  autoReview: boolean;
  /** The task's runs, any automation (the newest few hundred are plenty). */
  runs: readonly SailRun[];
  /** When the board first saw the PR at its current head (`headSeenSince`), ms since the epoch. */
  headSince: number;
  now: number;
}

/**
 * What Review PRs waits for on a task's PR because its head is about to move, or null when it doesn't: the local loop is
 * still going (`prWaitsForLocalReview`), the head moved under two minutes ago, or the task's agent is at work on it (a
 * T3 thread of the task's `working`, an agent session `busy`, or a Start planned, Fix PRs, Task sessions or custom
 * automation run that is queued, running or whose T3 thread is still `working` or terminal session `busy`). A thread
 * waiting on CI or the user doesn't hold it: it may be waiting on this very review. A submitted round with minors left
 * open counts as an ended loop, but the agent is told to fix them, so it is the agent being at work that holds the PR,
 * with auto-review on or off. That stops holding 45 minutes after the later of the round's submission and the head move.
 *
 * `until` is when the wait ends by itself at the latest (ms since the epoch), so Sail looks again then rather than at
 * its next tick; null for the local loop, whose end the board hears of.
 */
export function prAgentWait({
  task,
  autoReview,
  runs,
  headSince,
  now,
}: PrAgentWaitInput): { until: number | null } | null {
  if (prWaitsForLocalReview(task.status, task.review, autoReview)) return { until: null };
  if (now - headSince < PR_SETTLE_MS) return { until: headSince + PR_SETTLE_MS };
  const submitted = task.review?.completedAt ? Date.parse(task.review.completedAt) : Number.NEGATIVE_INFINITY;
  const ceiling = Math.max(headSince, submitted) + AGENT_WAIT_CEILING_MS;
  if (now >= ceiling) return null;
  const atWork =
    workingLinks(task, now).length > 0 ||
    runs.some(
      (r) => isAgentRun(r) && (r.status === "queued" || r.status === "running" || runAgentWorking(task, r, now, true)),
    );
  return atWork ? { until: ceiling } : null;
}
