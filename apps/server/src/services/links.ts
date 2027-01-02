import {
  AGENT_HARNESSES,
  agentSessionUrl,
  isMockupLink,
  isOfRepository,
  isT3ThreadId,
  isThreadAtWork,
  isWaitingSession,
  linkMachineOf,
  MOCKUP_LABEL,
  classifyLink,
  rejectedValueText,
  splitPagePath,
  nextPrChanges,
  t3DesktopThreadUrl,
  taskLabel,
  taskTarget,
  webAddressesIn,
  type AgentSessionRef,
  type AgentSessionSnapshot,
  type ClassifiedLink,
  type LinkInput,
  type LinkMachine,
  type PrSnapshot,
  type T3ThreadRef,
  type T3ThreadSnapshot,
  type TaskLink,
  type TicketRef,
  type TicketSystem,
} from "@repo/contracts";
import { z } from "zod";
import { parseJson } from "../db/database.ts";
import { toLink, type LinkRow } from "../db/repos/links.ts";
import type { TaskRecord } from "../db/repos/tasks.ts";
import { AppError, notFound } from "../errors.ts";
import type { Core, Effects } from "./core.ts";
import type { NotificationsService } from "./notifications.ts";
import { targetFrom } from "./targets.ts";
import type { AddLinkOptions, LinkSnapshot, LinksService, SettingsService, TasksService } from "./types.ts";

/** Resolves link input to a kind, canonical url and ref. */
const MAX_LISTED_TASKS = 3;

export function classifyLinkInput(input: LinkInput, ticketSystems: readonly TicketSystem[]): ClassifiedLink {
  if (input.t3Thread) {
    return { kind: "t3_thread", url: t3DesktopThreadUrl(input.t3Thread), ref: input.t3Thread };
  }
  if (input.agentSession) {
    const ref = { ...input.agentSession, sessionId: input.agentSession.sessionId.toLowerCase() };
    return { kind: "agent_session", url: agentSessionUrl(ref), ref };
  }
  const value = input.value?.trim();
  if (!value) {
    throw new AppError("VALIDATION", "Provide a link value (URL or ticket key), a t3Thread or an agentSession");
  }
  // Keys are usually upper case; one an agent typed in lower case ("abc-12") counts when only its upper case matches.
  const asUpper = classifyLink(value.toUpperCase(), { ticketSystems });
  const classified = classifyLink(value, { ticketSystems }) ?? (asUpper?.kind === "ticket" ? asUpper : null);
  if (!classified) throw new AppError("VALIDATION", `Not a recognisable link: ${rejectedValueText(value)}`);
  const canonical: ClassifiedLink =
    classified.kind === "t3_thread" ? { ...classified, url: t3DesktopThreadUrl(classified.ref) } : classified;
  if (!input.kind || input.kind === canonical.kind) return canonical;
  if (input.kind === "url") return { kind: "url", url: canonical.url };
  if (input.kind === "pr" && canonical.kind === "url") return { kind: "pr", url: canonical.url, ref: null };
  throw new AppError("VALIDATION", `${rejectedValueText(value)} does not look like a ${input.kind} link`);
}

/**
 * A session's window, a thread's role, whether it plans several tasks and whether its label is its title are stored
 * beside the ref (see toLink); relinking keeps them.
 */
const refJson = (
  c: ClassifiedLink,
  {
    window,
    role,
    planning,
    titled,
  }: Pick<AddLinkOptions, "window" | "role" | "planning"> & { titled?: boolean | undefined },
): string | null => {
  switch (c.kind) {
    case "pr":
      return c.ref ? JSON.stringify(c.ref) : null;
    case "t3_thread":
      return JSON.stringify({
        ...c.ref,
        ...(role ? { role } : {}),
        ...(planning ? { planning } : {}),
        ...(titled ? { titled } : {}),
      });
    case "ticket":
    case "issue":
      return JSON.stringify(c.ref);
    case "agent_session":
      return JSON.stringify(window ? { ...c.ref, window } : c.ref);
    case "url":
      return null;
  }
};

/** The machine a session or thread is linked on now, when the link had another one or none; else null. */
const movedMachine = (stored: LinkMachine | undefined, now: LinkMachine | undefined): LinkMachine | null =>
  now && (now.id !== stored?.id || now.name !== stored.name) ? now : null;

/**
 * A link to a task on a board (`?task=`), which a message about the task may well have: one at this board's own address, or
 * a board's page that names a task by its uuid, as another board's. Any other page may have a `task` of its own.
 */
function isBoardTaskUrl(url: URL, boardUrl: string | null): boolean {
  const task = url.searchParams.get("task");
  if (!task) return false;
  if (boardUrl && URL.canParse(boardUrl) && new URL(boardUrl).origin === url.origin) return true;
  return splitPagePath(url.pathname).path === "/" && z.uuid().safeParse(task).success;
}

/** A thread's page in T3 Code, `/<environment>/<thread>`, whichever machine's T3 Code it is. */
function isT3ThreadPage(url: URL): boolean {
  const [environment, thread, ...rest] = url.pathname.split("/").filter(Boolean).map(decoded);
  return rest.length === 0 && z.uuid().safeParse(environment).success && !!thread && isT3ThreadId(thread);
}

const decoded = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/** A thread snapshot's title; null for none. Stored JSON isn't checked, and a title is no reason to lose a status. */
const titleIn = (snapshot: unknown): string | null => {
  const title = (snapshot as { title?: unknown } | null)?.title;
  return typeof title === "string" ? title.trim() || null : null;
};

/**
 * What a T3 thread's link is called once this snapshot is stored: its title while nobody named it, so the name outlives
 * the snapshot, which backups leave out. `titled` beside the ref says the label is one kept so, which follows the
 * thread's own; one somebody gave never does, also when it reads the same. Null leaves the label as it is.
 */
function keptThreadTitle(row: LinkRow, snapshot: LinkSnapshot | null): string | null {
  if (row.kind !== "t3_thread" || !snapshot) return null;
  const title = titleIn(snapshot);
  const named = row.label?.trim();
  const ref = parseJson<{ titled?: boolean }>(row.ref_json);
  return ref && (!named || ref.titled === true) && title && title !== named ? title : null;
}

/** The link `value` (a URL or ticket key, as `link` takes them) names among a task's links, if any. */
function matchingLink(rows: readonly LinkRow[], value: string, ticketSystems: readonly TicketSystem[]): LinkRow | null {
  let classified: ClassifiedLink | null = null;
  try {
    classified = classifyLinkInput({ value }, ticketSystems);
  } catch {
    // Not something `link` would take; it can still equal a stored URL.
  }
  const sameTicket = (row: LinkRow): boolean => {
    if (classified?.kind !== "ticket" || row.kind !== "ticket") return false;
    const ref = parseJson<TicketRef>(row.ref_json);
    return ref?.system === classified.ref.system && ref.key === classified.ref.key;
  };
  return (
    rows.find((r) => r.url === value) ??
    rows.find((r) => classified && r.kind === classified.kind && r.url === classified.url) ??
    rows.find(sameTicket) ??
    null
  );
}

/** Actor recorded when merged pull requests move a task to Done. */
export const GITHUB_ACTOR = "github";

type PolledPr = Extract<TaskLink, { kind: "pr" }> & { ref: NonNullable<Extract<TaskLink, { kind: "pr" }>["ref"]> };

const isFinished = (state: PrSnapshot["state"] | null | undefined): boolean => state === "merged" || state === "closed";

/**
 * A task's polled PRs. Links without a ref, or on a host that isn't polled (not GitHub, or `gh` isn't
 * signed in to it), are never fetched, so they can't hold a task back. One fetched before still counts,
 * so a sign-in check that fails for a moment can't let its open PR be skipped.
 */
const polledPrs = (links: readonly TaskLink[], polls: (host: string) => boolean): PolledPr[] =>
  links.filter((l): l is PolledPr => l.kind === "pr" && l.ref !== null && (l.snapshot !== null || polls(l.ref.host)));

/**
 * True when a task's pull requests are done with: every polled PR is merged or closed, and at least one merged.
 * A PR not fetched yet counts as unfinished, so one merge can't finish a task whose other PR is still open.
 */
export function prsCompleteTask(links: readonly TaskLink[], polls: (host: string) => boolean): boolean {
  const prs = polledPrs(links, polls);
  return prs.some((l) => l.snapshot?.state === "merged") && prs.every((l) => isFinished(l.snapshot?.state));
}

export interface LinksModule {
  service: LinksService;
  /**
   * Inside an open write: moves a Review task to Done (actor "github") when `prsCompleteTask` holds for its links.
   * The tasks service calls this when a task enters Review, so a merge seen earlier still completes it.
   */
  completeIfPrsDone(taskId: string): void;
}

/** The number in a mockup's name as `addMockups` gives it: 1 for "Mockup", 2 for "Mockup 2", 0 for any other link. */
function mockupNumber(link: TaskLink): number {
  const [word, number, ...rest] = (link.label ?? "").split(" ");
  if (link.kind !== "url" || word !== MOCKUP_LABEL || rest.length > 0) return 0;
  return number === undefined ? 1 : /^\d{1,6}$/.test(number) ? Number(number) : 0;
}

/** Task links (PRs, tickets, T3 threads, URLs) and their poller snapshots. */
export function createLinksService(
  core: Core,
  deps: {
    task: (id: string) => TaskRecord;
    tasks: Pick<TasksService, "move" | "addNote" | "summary">;
    /** Re-derives an epic's status, which depends on whether its PR from the integration branch has merged. */
    syncEpic: (epicId: string, actor: string, fx: Effects) => void;
    settings: SettingsService;
    notifications: NotificationsService;
    polls: (host: string) => boolean;
    /** Where the user opens this board, by which its own links are known. */
    boardUrl?: (() => string) | undefined;
  },
): LinksModule {
  const { repos } = core;

  /**
   * Whether a merged PR took the task's work where it goes: into its target branch (its own, its epic's or its
   * project's), or already into the default branch, in the project's own repository: another one has a `develop` or
   * `main` too, so a project that has none (any more) says of no merge that it is the one. Only a branch the board made
   * tells by its name alone. With no target any merge completes the task, as does one into a base the board didn't read.
   */
  const reachedTarget = (taskId: string, ref: PolledPr["ref"] | null, snapshot: PrSnapshot | null): boolean => {
    const task = deps.tasks.summary(taskId);
    const { branch, boardMade } = taskTarget(task);
    if (branch === null) return true;
    const repository = repos.projects.get(task.projectId)?.repository;
    if (repository ? ref && !isOfRepository(ref, repository) : !boardMade) return false;
    if (!snapshot?.baseRef) return true;
    return snapshot.baseRef === branch || snapshot.baseRef === snapshot.defaultBranch;
  };

  /** Says once why the task stays in Review though its pull requests are done with: none went into its target. */
  const noteOtherBase = (taskId: string, merged: readonly PolledPr[]): void => {
    const task = deps.tasks.summary(taskId);
    const target = taskTarget(task);
    const { branch } = target;
    const repository = repos.projects.get(task.projectId)?.repository;
    const elsewhere = (l: PolledPr) => Boolean(repository) && !isOfRepository(l.ref, repository!);
    // The project's own says more than one of another repository, which never was to go into the target.
    const pr = merged.find((l) => !elsewhere(l)) ?? merged[0];
    const into = `${pr!.snapshot?.baseRef ?? "a branch the board doesn't know"}${elsewhere(pr!) ? ` of ${pr!.ref.repo}` : ""}`;
    const text =
      repository || target.boardMade
        ? `PR #${pr!.ref.number} merged into ${into}, not into ${branch}, ${targetFrom(target)}, so the ` +
          `task stays in Review. Move it to Done if that is where its work belongs, or open a pull request into ${branch}.`
        : `PR #${pr!.ref.number} merged into ${into} of ${pr!.ref.repo}, but the task's project has no repository, so the ` +
          `board can't tell whether that is where its work goes (${branch}, ${targetFrom(target)}). The task stays in ` +
          "Review: move it to Done if it is.";
    if (repos.logbook.ofTypes([taskId], ["note"]).some((note) => note.payload.text === text)) return;
    deps.tasks.addNote(taskId, text, GITHUB_ACTOR);
  };

  /** `creditLinkId` names the PR recorded as the merge, when it is one of the merged ones. */
  const completeIfPrsDone = (taskId: string, creditLinkId?: string): void => {
    const task = deps.task(taskId);
    // An epic is not moved by its PRs merging as a task is; setSnapshot re-syncs it instead (syncEpicStatus).
    if (task.status !== "review" || task.archivedAt !== null || task.kind === "epic") return;
    const links = repos.links.forTasks([task.id]).map(toLink);
    if (!prsCompleteTask(links, deps.polls)) return;
    const reopenedAt = repos.logbook.lastReopenedAt(task.id);
    // What merged before the task was reopened wasn't enough, so it finishes nothing now. One seen merging just now
    // counts when GitHub didn't say when that was.
    const isNew = (l: PolledPr) => {
      if (reopenedAt === null) return true;
      const mergedAt = l.snapshot?.mergedAt;
      return mergedAt ? Date.parse(mergedAt) >= Date.parse(reopenedAt) : l.id === creditLinkId;
    };
    const allMerged = polledPrs(links, deps.polls).filter((l) => l.snapshot?.state === "merged" && isNew(l));
    if (allMerged.length === 0) return;
    const merged = allMerged.filter((l) => reachedTarget(task.id, l.ref, l.snapshot));
    if (merged.length === 0) return noteOtherBase(task.id, allMerged);
    const pr = merged.find((l) => l.id === creditLinkId) ?? merged[0]!;
    try {
      deps.tasks.move(task.id, { status: "done" }, GITHUB_ACTOR, { mergedPr: `${pr.ref.repo}#${pr.ref.number}` });
    } catch (error) {
      // move's plan check rejects a Review task whose steps were all removed; keep the snapshot rather than roll it back.
      if (error instanceof AppError && error.code === "PLAN_REQUIRED") return;
      throw error;
    }
  };

  /**
   * After a change to a task's PRs: the epic it is, or the one it is in when that delivers through a branch that existed
   * already, whose merge counts only from when the last of its tasks' PRs went in (summaries.ts epicMergeOf).
   */
  const syncEpicsOf = (taskId: string, actor: string, fx: Effects): void => {
    deps.syncEpic(taskId, actor, fx);
    const { parentId } = deps.task(taskId);
    if (parentId && deps.task(parentId).integrationBranchAdopted) deps.syncEpic(parentId, actor, fx);
  };

  /**
   * Moves a Review task to Done once its PRs are finished. Only runs when this PR has just become merged or
   * closed, so re-polling a merged PR never pulls back a task the user moved out of Done.
   */
  const completeOnMerge = (row: LinkRow, before: string | null): void => {
    const wasFinished = isFinished(parseJson<PrSnapshot>(before)?.state);
    if (wasFinished || !isFinished(parseJson<PrSnapshot>(row.snapshot_json)?.state)) return;
    completeIfPrsDone(row.task_id, row.id);
  };

  /**
   * The PR's snapshot with when its head was first seen here. It is kept from the stored one until the head moves, so
   * a poll that reads nothing new stores the same snapshot. A first read (a link just added, a task just handed over,
   * a restored board) counts from now: how long the head had been there isn't known, and the merge gate waits on it.
   */
  const withHeadSeenAt = (row: LinkRow, next: PrSnapshot, at: string): PrSnapshot => {
    const prev = parseJson<PrSnapshot>(row.snapshot_json);
    const moved = prev?.headOid && next.headOid && prev.headOid !== next.headOid;
    if (!prev || moved) return { ...next, headSeenAt: moved ? at : (next.headSeenAt ?? at) };
    // A snapshot stored before this was: the head's recorded move, else the link's creation.
    const before = () => repos.links.prChanges([row.id]).get(row.id)?.newHead ?? row.created_at;
    return { ...next, headSeenAt: next.headSeenAt ?? prev.headSeenAt ?? before() };
  };

  /**
   * The PR's snapshot with whether it took the task's work where that went (`tookWork`), decided as it is first seen
   * merged: the target can change afterwards, and the work stays where it is. Nothing is said for a task with no target,
   * nor for a merge stored before this was.
   */
  const withTookWork = (row: LinkRow, next: PrSnapshot): PrSnapshot => {
    const prev = parseJson<PrSnapshot>(row.snapshot_json);
    if (next.state !== "merged") return next;
    if (prev?.state === "merged") return prev.tookWork ? { ...next, tookWork: true } : next;
    const task = deps.task(row.task_id);
    const had = task.kind !== "epic" && next.baseRef && taskTarget(deps.tasks.summary(task.id)).branch !== null;
    return had && reachedTarget(task.id, parseJson<PolledPr["ref"]>(row.ref_json), next)
      ? { ...next, tookWork: true }
      : next;
  };

  /**
   * Tells the inbox about a poll that moved a link into a state that needs the user. Only a change counts: a link
   * seen for the first time (no snapshot before) was already in whatever state it is in when it was linked.
   */
  const notifyOnChange = (row: LinkRow, before: string | null, after: string | null): void => {
    const was = parseJson<PrSnapshot | T3ThreadSnapshot | AgentSessionSnapshot>(before);
    const now = parseJson<PrSnapshot | T3ThreadSnapshot | AgentSessionSnapshot>(after);
    if (!was || !now) return;
    const task = deps.task(row.task_id);
    const named = `${taskLabel(task)} ${task.title}`;
    if (row.kind === "pr") {
      const prev = was as PrSnapshot;
      const next = now as PrSnapshot;
      // What the PR's notifications reported is moot once it is finished, or has since got better.
      if (next.state !== "open" && next.state !== "draft") {
        deps.notifications.resolve({ keyPrefix: `checks:${row.id}:` });
        deps.notifications.resolve({ keyPrefix: `changes:${row.id}:` });
        return;
      }
      if (next.checks !== "failing") deps.notifications.resolve({ keyPrefix: `checks:${row.id}:` });
      if (next.reviewDecision !== "changes_requested") deps.notifications.resolve({ keyPrefix: `changes:${row.id}:` });
      const ref = parseJson<{ number: number }>(row.ref_json);
      const label = ref ? `PR #${ref.number}` : "PR";
      if (next.checks === "failing" && (prev.checks !== "failing" || prev.headOid !== next.headOid)) {
        // Only the current head's failure stands: an older head's is obsolete.
        deps.notifications.resolve({ keyPrefix: `checks:${row.id}:` });
        deps.notifications.notify({
          kind: "pr_checks_failing",
          taskId: task.id,
          title: `Checks failing on ${label}`,
          body: named,
          dedupeKey: `checks:${row.id}:${next.headOid ?? next.updatedAt ?? ""}`,
        });
      }
      if (next.reviewDecision === "changes_requested" && prev.reviewDecision !== "changes_requested") {
        deps.notifications.resolve({ keyPrefix: `changes:${row.id}:` });
        deps.notifications.notify({
          kind: "pr_changes_requested",
          taskId: task.id,
          title: `Changes requested on ${label}`,
          body: named,
          dedupeKey: `changes:${row.id}:${next.updatedAt ?? ""}`,
        });
      }
    } else if (row.kind === "t3_thread") {
      const prev = was as T3ThreadSnapshot;
      const next = now as T3ThreadSnapshot;
      const ref = parseJson<T3ThreadRef>(row.ref_json);
      if (!ref) return;
      // One question is one notification however many tasks share the thread (a bulk planning session links it
      // from each), so the key names the thread, not the link.
      const threadKey = `thread:${ref.environmentId}:${ref.threadId}:`;
      const waiting = (s: T3ThreadSnapshot) => s.status === "input" || s.status === "approval";
      if (!waiting(next) || next.archived) {
        deps.notifications.resolve({ keyPrefix: threadKey });
        // The reminder that it has waited a while (reminders.ts) is over too.
        deps.notifications.resolve({ keyPrefix: `waiting:${row.id}:` });
      }
      // Waiting again on the same thing counts when the thread was active in between, which a poll can miss.
      const askedAgain = prev.status === next.status && (next.lastActivityAt ?? "") > (prev.lastActivityAt ?? "");
      if (waiting(next) && !next.archived && (!waiting(prev) || prev.status !== next.status || askedAgain)) {
        // The tasks still open: a finished one has nothing left to do with the question.
        const open = repos.links
          .byThread(ref.environmentId, ref.threadId)
          .map((l) => deps.task(l.task_id))
          .filter((t) => t.status !== "done");
        const tasks = open.length > 0 ? open : [task];
        deps.notifications.notify({
          kind: "thread_waiting",
          taskId: tasks[0]!.id,
          title: next.status === "input" ? "Thread waiting for input" : "Thread waiting for approval",
          // The thread's title first: the inbox row clips a long body to two lines.
          body: `${next.title}\n${listed(tasks)}`,
          dedupeKey: `${threadKey}${next.status}:${next.lastActivityAt ?? ""}`,
        });
      }
    } else if (row.kind === "agent_session") {
      // As for a T3 thread: an agent session that asks a question or wants a tool allowed (only agy says so).
      const prev = was as AgentSessionSnapshot;
      const next = now as AgentSessionSnapshot;
      const ref = parseJson<AgentSessionRef>(row.ref_json);
      if (!ref) return;
      const sessionKey = `session:${ref.harness}:${ref.sessionId}:`;
      if (!isWaitingSession(next.status)) {
        deps.notifications.resolve({ keyPrefix: sessionKey });
        deps.notifications.resolve({ keyPrefix: `waiting:${row.id}:` });
        return;
      }
      const askedAgain = prev.status === next.status && (next.lastActivityAt ?? "") > (prev.lastActivityAt ?? "");
      if (isWaitingSession(prev.status) && prev.status === next.status && !askedAgain) return;
      const shared = repos.links
        .byKindActive("agent_session")
        .filter((l) => {
          const other = parseJson<AgentSessionRef>(l.ref_json);
          return other?.harness === ref.harness && other.sessionId === ref.sessionId;
        })
        .map((l) => deps.task(l.task_id))
        .filter((t) => t.status !== "done");
      const tasks = shared.length > 0 ? shared : [task];
      const name = row.label?.trim() || next.title?.trim() || `${AGENT_HARNESSES[ref.harness].label} session`;
      deps.notifications.notify({
        kind: "session_waiting",
        taskId: tasks[0]!.id,
        title: next.status === "input" ? "Session waiting for input" : "Session waiting for approval",
        body: `${name}\n${listed(tasks)}`,
        dedupeKey: `${sessionKey}${next.status}:${next.lastActivityAt ?? ""}`,
      });
    }
  };

  /** The tasks a notification is about, one a line, the rest counted. */
  const listed = (tasks: readonly TaskRecord[]): string => {
    const labels = tasks.slice(0, MAX_LISTED_TASKS).map((t) => `${taskLabel(t)} ${t.title}`);
    if (tasks.length > MAX_LISTED_TASKS) labels.push(`+${tasks.length - MAX_LISTED_TASKS} more`);
    return labels.join("\n");
  };

  const rowOrThrow = (id: string): LinkRow => {
    const row = repos.links.row(id);
    if (!row) throw notFound("Link", id);
    return row;
  };

  /**
   * A session or thread linked on another machine now: what was read of it on the one before says nothing of it there,
   * and one that said it works would go on saying so, as nothing may read it again.
   */
  const forgetStatus = (row: LinkRow): void => {
    service.setSnapshot(row.id, null);
    deps.notifications.resolve({ keyPrefix: `waiting:${row.id}:` });
    const ref = parseJson<Partial<AgentSessionRef & T3ThreadRef>>(row.ref_json);
    const status = parseJson<{ status?: string }>(row.snapshot_json)?.status;
    if (!ref || (status !== "input" && status !== "approval")) return;
    const about =
      row.kind === "t3_thread"
        ? `thread:${ref.environmentId}:${ref.threadId}:`
        : `session:${ref.harness}:${ref.sessionId}:`;
    deps.notifications.resolve({ keyPrefix: about });
  };

  let named: { stamp: string; machines: ReadonlySet<string> } | null = null;
  /** The machines links name: each round with a machine asks for the links that name it, and most have none. */
  const machinesNamed = (): ReadonlySet<string> => {
    const stamp = repos.changes();
    if (named && named.stamp === stamp) return named.machines;
    const machines = new Set(repos.links.machinesNamed());
    named = stamp === null ? null : { stamp, machines };
    return machines;
  };

  const service: LinksService = {
    threadsLinked: (taskId) => repos.logbook.linksAdded(taskId, "t3_thread"),

    add(taskId, input, actor, opts = {}) {
      return core.write((fx) => {
        const task = deps.task(taskId);
        const systems = deps.settings.get().ticketSystems;
        const classified = classifyLinkInput(
          input,
          opts.ticketSystem ? systems.filter((t) => t.id === opts.ticketSystem) : systems,
        );
        if ((classified.kind === "agent_session" || classified.kind === "t3_thread") && task.manual) {
          throw new AppError(
            "VALIDATION",
            `${taskLabel(task)} is a manual task, which people do and agents leave alone, so no agent session or thread ` +
              "is linked to it. Make it a code task first (update_task manual: false) if an agent should work on it.",
          );
        }
        const existing =
          repos.links.find(task.id, classified.kind, classified.url) ??
          // A ticket is one link however it was written: a bare key, or any of its URLs.
          (classified.kind === "ticket"
            ? repos.links.forTasks([task.id]).find((l) => {
                const ref = l.kind === "ticket" ? parseJson<TicketRef>(l.ref_json) : null;
                return ref?.system === classified.ref.system && ref.key === classified.ref.key;
              })
            : undefined);
        if (existing) {
          // Asking for a link the board added by itself makes it one asked for, which a rename leaves alone.
          if (existing.auto && !opts.auto) {
            repos.links.setAuto(existing.id, false);
            fx.task(task.id);
          }
          // A session is one link however often it is linked, but an agent may correct the folder it gave (Claude
          // finds a conversation to resume by its folder) or rename the session as its work changes (planning, then
          // implementing): the newest one wins. So does the machine it is on, whose runner may have been set up anew.
          if (classified.kind === "agent_session") {
            const stored = parseJson<Partial<AgentSessionRef> & { window?: string }>(existing.ref_json);
            const before = stored?.cwd;
            const relabel = input.label && input.label !== existing.label ? input.label : null;
            const moved = movedMachine(stored?.machine, classified.ref.machine);
            if (before !== classified.ref.cwd || relabel || moved) {
              if (before !== classified.ref.cwd || moved) {
                // A link that names no machine doesn't say the session left the one it is on.
                const machine = classified.ref.machine ?? stored?.machine;
                const ref = machine ? { ...classified.ref, machine } : classified.ref;
                repos.links.setRef(
                  existing.id,
                  refJson({ ...classified, ref }, { window: opts.window ?? stored?.window })!,
                );
                if (moved && moved.id !== stored?.machine?.id) forgetStatus(existing);
              }
              if (relabel) repos.links.setLabel(existing.id, relabel);
              fx.log(task.id, actor, "link_updated", {
                linkId: existing.id,
                kind: existing.kind,
                ...(before !== classified.ref.cwd ? { from: before, to: classified.ref.cwd } : {}),
                ...(relabel ? { label: relabel } : {}),
                ...(moved ? { machine: moved.name } : {}),
              });
              fx.task(task.id);
              return toLink(repos.links.row(existing.id)!);
            }
          }
          // A thread asked for as a follow-up or for planning is one, however it was linked before: a machine sends the
          // link of a thread it started without the role, and that may arrive before the answer that carries the role.
          // Nor does a link that doesn't say so, as the agent's own, take it away.
          if (classified.kind === "t3_thread") {
            const stored = parseJson<Partial<T3ThreadRef> & { role?: "followup"; planning?: true; titled?: boolean }>(
              existing.ref_json,
            );
            const role = opts.role ?? stored?.role;
            const planning = opts.planning ?? stored?.planning;
            const moved = movedMachine(stored?.machine, classified.ref.machine);
            if (moved || role !== stored?.role || planning !== stored?.planning) {
              const machine = classified.ref.machine ?? stored?.machine;
              const ref = machine ? { ...classified.ref, machine } : classified.ref;
              const beside = { ...(role ? { role } : {}), ...(planning ? { planning } : {}), titled: stored?.titled };
              repos.links.setRef(existing.id, refJson({ ...classified, ref }, beside)!);
              if (moved && moved.id !== stored?.machine?.id) forgetStatus(existing);
              if (moved) {
                fx.log(task.id, actor, "link_updated", {
                  linkId: existing.id,
                  kind: existing.kind,
                  machine: moved.name,
                });
              }
              fx.task(task.id);
              return toLink(repos.links.row(existing.id)!);
            }
          }
          // A page linked without saying what it is can be named later, which is how an agent marks it as the mockup.
          if (classified.kind === "url" && input.label && input.label !== existing.label) {
            repos.links.setLabel(existing.id, input.label);
            fx.log(task.id, actor, "link_updated", { linkId: existing.id, kind: existing.kind, label: input.label });
            fx.task(task.id);
            return toLink(repos.links.row(existing.id)!);
          }
          return toLink(existing);
        }
        const row: LinkRow = {
          id: core.newId(),
          task_id: task.id,
          kind: classified.kind,
          url: classified.url,
          label: input.label ?? null,
          ref_json: refJson(classified, opts),
          snapshot_json: null,
          synced_at: null,
          created_at: core.stamp(),
          auto: opts.auto ? 1 : 0,
        };
        repos.links.insert(row);
        fx.log(task.id, actor, "link_added", { linkId: row.id, kind: row.kind, url: row.url });
        if (row.kind === "pr") deps.syncEpic(task.id, actor, fx);
        return toLink(row);
      });
    },

    addMockups(taskId, text, actor) {
      core.write((fx) => {
        const opts = { ticketSystems: deps.settings.get().ticketSystems, t3: core.t3Status() };
        const pages = new Map<string, string>();
        for (const address of webAddressesIn(text)) {
          if (!URL.canParse(address) || classifyLink(address, opts)?.kind !== "url") continue;
          const url = new URL(address);
          if (isBoardTaskUrl(url, deps.boardUrl?.() ?? null) || isT3ThreadPage(url)) continue;
          if (!pages.has(url.href)) pages.set(url.href, address);
        }
        if (pages.size === 0) return;
        const mockups = () => repos.links.forTasks([taskId]).map(toLink);
        // The panel lists the newest first, so the pages of this request are dated after every other mockup, one linked
        // before included, and the first it names (usually the mockup itself) last of all.
        const newest = Math.max(
          ...mockups()
            .filter(isMockupLink)
            .map((link) => Date.parse(link.createdAt)),
        );
        let at = Math.max(core.now().getTime(), newest + pages.size);
        for (const [page, address] of pages) {
          const links = mockups();
          const linked = links.find((l) => l.kind === "url" && URL.canParse(l.url) && new URL(l.url).href === page);
          let id = linked?.id;
          if (!linked || !isMockupLink(linked)) {
            const last = Math.max(0, ...links.map(mockupNumber));
            const label = linked?.label
              ? `${MOCKUP_LABEL}: ${linked.label}`
              : last > 0
                ? `${MOCKUP_LABEL} ${last + 1}`
                : MOCKUP_LABEL;
            id = service.add(taskId, { value: linked?.url ?? address, label }, actor).id;
          }
          repos.links.setCreatedAt(id!, new Date(at--).toISOString());
        }
        fx.task(taskId);
      });
    },

    remove(linkId, actor) {
      core.write((fx) => {
        const row = rowOrThrow(linkId);
        repos.links.delete(linkId);
        fx.log(row.task_id, actor, "link_removed", { kind: row.kind, url: row.url });
        if (row.kind === "pr") syncEpicsOf(row.task_id, actor, fx);
      });
    },

    unlink(taskId, value, actor) {
      return core.write((fx) => {
        const task = deps.task(taskId);
        const wanted = value.trim();
        const rows = repos.links.forTasks([task.id]);
        const row = rows.find((l) => l.id === wanted) ?? matchingLink(rows, wanted, deps.settings.get().ticketSystems);
        if (!row) {
          throw new AppError("NOT_FOUND", `${taskLabel(task)} has no link matching "${wanted}"`);
        }
        const link = toLink(row);
        repos.links.delete(row.id);
        fx.log(task.id, actor, "link_removed", { kind: row.kind, url: row.url });
        fx.task(task.id);
        if (row.kind === "pr") syncEpicsOf(task.id, actor, fx);
        return link;
      });
    },

    removeAutoTickets(taskId, keep, actor) {
      core.write((fx) => {
        let removed = false;
        const kept = new Set(keep.map((r) => `${r.system}:${r.key}`));
        for (const row of repos.links.forTasks([taskId])) {
          if (row.kind !== "ticket" || !row.auto) continue;
          const ref = parseJson<TicketRef>(row.ref_json);
          if (!ref || kept.has(`${ref.system}:${ref.key}`)) continue;
          repos.links.delete(row.id);
          removed = true;
          fx.log(taskId, actor, "link_removed", { kind: row.kind, url: row.url, auto: true });
        }
        if (removed) fx.task(taskId);
      });
    },

    get: (linkId) => toLink(rowOrThrow(linkId)),

    listByKind: (kind): TaskLink[] => repos.links.byKindActive(kind).map(toLink),

    prChanges: (linkIds) => repos.links.prChanges(linkIds),

    setWindow(linkId, window) {
      core.write((fx) => {
        const row = rowOrThrow(linkId);
        if (row.kind !== "agent_session") throw new AppError("VALIDATION", "Only agent sessions have a window");
        const { window: before, ...ref } = parseJson<{ window?: string }>(row.ref_json) ?? {};
        if ((before ?? null) === window) return;
        repos.links.setRef(linkId, JSON.stringify(window ? { ...ref, window } : ref));
        fx.task(row.task_id);
      });
    },

    readStamp: () => core.stamp(),

    agentsOnMachines: () =>
      repos.links.agentsOnMachines().map((row) => ({ machineId: row.machine_id, link: toLink(row) })),

    namingMachine: (instanceId) =>
      machinesNamed().has(instanceId) ? repos.links.namingMachine(instanceId).map(toLink) : [],

    unreadAgents: () => repos.links.unreadAgents().map(toLink),

    foundOn(linkId, { was, machine, snapshot, readAt }) {
      return core.write(() => {
        const row = repos.links.row(linkId);
        // Unlinked, linked again or read while the machine was asked: what it says is of the link as it was.
        if (!row || row.snapshot_json || linkMachineOf(toLink(row)) !== was) return false;
        const ref = parseJson<Record<string, unknown>>(row.ref_json);
        repos.links.setRef(linkId, JSON.stringify({ ...ref, machine }));
        service.setSnapshot(linkId, snapshot, { readAt });
        return true;
      });
    },

    readFailed(linkId, read) {
      const row = rowOrThrow(linkId);
      const link = toLink(row);
      if (linkMachineOf(link) !== read.machineId || deps.task(row.task_id).status !== "planned") return;
      if (row.synced_at && Date.parse(row.synced_at) > Date.parse(read.readAt)) return;
      // What is stored as unheard or unknown already is left, so a read that goes on failing writes nothing.
      if (link.kind === "agent_session") {
        const { snapshot } = link;
        if (!snapshot || snapshot.status === "unknown") return;
        if (snapshot.status === "busy" || isWaitingSession(snapshot.status)) return;
        service.setSnapshot(linkId, { ...snapshot, status: "unknown" }, read);
        return;
      }
      if (link.kind !== "t3_thread" || !link.snapshot || !row.synced_at) return;
      if (isThreadAtWork(link.snapshot.status) || link.snapshot.settled || link.snapshot.archived) return;
      core.write((fx) => {
        repos.links.setSnapshot(linkId, row.snapshot_json, null);
        fx.task(row.task_id);
      });
    },

    setSnapshot(linkId, snapshot, opts = {}) {
      core.write((fx) => {
        const row = rowOrThrow(linkId);
        // A read asked before the one stored already is older news, however late it came back.
        if (opts.readAt && row.synced_at && Date.parse(opts.readAt) < Date.parse(row.synced_at)) return;
        if (opts.machineId && linkMachineOf(toLink(row)) !== opts.machineId) return;
        // What a PR's read found counts as seen now, not as it was asked: the waits after a push run from it (the settle
        // before a review, `checksWait`), and would lose the time the read took. `readAt` only orders the reads.
        const seenAt = core.stamp();
        const stored =
          row.kind === "pr" && snapshot
            ? withTookWork(row, withHeadSeenAt(row, snapshot as PrSnapshot, seenAt))
            : snapshot;
        const json = stored ? JSON.stringify(stored) : null;
        const store = () => repos.links.setSnapshot(linkId, json, opts.readAt ?? seenAt);
        // Most checks find what is stored already: only the time of the check is new, which only this task shows.
        if (json === row.snapshot_json) repos.changes.quietlyFor(row.task_id, store);
        else store();
        // One cleared before its title was ever kept (stored by a version that didn't) leaves it behind.
        const title = keptThreadTitle(row, snapshot ?? parseJson<LinkSnapshot>(row.snapshot_json));
        if (title) {
          repos.links.setLabel(linkId, title);
          repos.links.setRef(linkId, JSON.stringify({ ...parseJson<object>(row.ref_json), titled: true }));
          fx.task(row.task_id);
        }
        if (json === row.snapshot_json) return;
        if (row.kind === "pr") {
          const before = repos.links.prChanges([linkId]).get(linkId) ?? {};
          const after = nextPrChanges(
            parseJson<PrSnapshot>(row.snapshot_json),
            snapshot as PrSnapshot | null,
            before,
            seenAt,
          );
          if (JSON.stringify(after) !== JSON.stringify(before)) repos.links.setPrChanges(linkId, after);
        }
        fx.task(row.task_id);
        notifyOnChange(row, row.snapshot_json, json);
        if (row.kind === "pr") {
          // An epic's status follows its tasks and, for an integration epic, whether its PR from the branch merged.
          // Derived from the links as they are, so unlike a task it needs no "just became merged" guard.
          if (deps.task(row.task_id).kind !== "epic")
            completeOnMerge({ ...row, snapshot_json: json }, row.snapshot_json);
          syncEpicsOf(row.task_id, GITHUB_ACTOR, fx);
        }
      });
    },
  };

  return { service, completeIfPrsDone };
}
