import {
  approvalBlockText,
  isT3ThreadId,
  type ClassifiedLink,
  type IssueSnapshot,
  type PrSnapshot,
  type T3IntegrationStatus,
  type T3ThreadSnapshot,
  type T3ThreadStatus,
  type TaskLink,
  ticketHref,
  ticketLabel,
  type TicketSystem,
} from "@repo/contracts";
import { isSailSession, type SessionLink } from "~/components/sessions/sessions.logic";

/** What the "Add link" input will create, for the live preview. Null when unrecognised. */
export function describeLinkInput(
  link: ClassifiedLink | null,
  ticketSystems: readonly TicketSystem[] = [],
): { kind: ClassifiedLink["kind"]; label: string } | null {
  if (!link) return null;
  switch (link.kind) {
    case "pr":
      return { kind: "pr", label: link.ref ? `Pull request ${link.ref.repo}#${link.ref.number}` : "Pull request" };
    case "ticket":
      return { kind: "ticket", label: ticketLabel(ticketSystems, link.ref) };
    case "t3_thread":
      return { kind: "t3_thread", label: "T3 Code thread" };
    case "issue":
      return { kind: "issue", label: `GitHub issue ${link.ref.repo}#${link.ref.number}` };
    case "agent_session":
      return { kind: "agent_session", label: "Agent session" };
    case "url":
      if (isClaudeArtifactUrl(link.url)) return { kind: "url", label: CLAUDE_ARTIFACT_LABEL };
      return { kind: "url", label: `Link to ${hostnameOf(link.url) ?? link.url}` };
  }
}

/** What an unlabelled Claude artifact link reads as, instead of the hostname. */
export const CLAUDE_ARTIFACT_LABEL = "Claude artifact";

/**
 * A published Claude artifact: https://claude.ai/artifact/<id>, https://claude.ai/code/artifact/<uuid> or a public
 * share link, https://claude.ai/public/artifacts/<id>.
 */
export function isClaudeArtifactUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      (parsed.hostname === "claude.ai" || parsed.hostname === "www.claude.ai") &&
      /^\/(?:(?:code\/)?artifact|public\/artifacts)\/[^/]+\/?$/.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

/** GitHub's issue colours: green while open, purple once closed. */
export const ISSUE_STATE: Record<IssueSnapshot["state"], { label: string; tone: string }> = {
  open: { label: "Open", tone: "text-emerald-600 dark:text-emerald-300/90" },
  closed: { label: "Closed", tone: "text-violet-600 dark:text-violet-300/90" },
};

/** Why the "Add link" input isn't recognised: a T3 thread id needs a running T3 to know which environment it is in. */
export function unrecognisedLinkHint(value: string, t3: Pick<T3IntegrationStatus, "detected">): string {
  if (isT3ThreadId(value) && !t3.detected) {
    return "T3 Code isn't running, so this thread ID can't be placed. Start it, or paste the t3code:// link.";
  }
  return "Not recognised. Paste a full URL, a ticket key of a system set up in Settings, or a T3 thread ID.";
}

export function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

export const isWebUrl = (url: string) => /^https?:\/\//i.test(url);

/** The page of a ticket link: the stored URL when it is one, else its system's link template. */
export function ticketLinkHref(
  link: Extract<TaskLink, { kind: "ticket" }>,
  ticketSystems: readonly TicketSystem[] | null | undefined,
): string | null {
  if (isWebUrl(link.url)) return link.url;
  return ticketHref(
    ticketSystems?.find((s) => s.id === link.ref.system),
    link.ref.key,
  );
}

export interface ThreadStatusPresentation {
  label: string;
  colorClass: string;
  dotClass: string;
}

/** Live T3 thread status, coloured like T3's sidebar status pills. Idle shows nothing. */
export function threadStatusPresentation(status: T3ThreadStatus): ThreadStatusPresentation | null {
  switch (status) {
    case "working":
      return {
        label: "Working",
        colorClass: "text-sky-600 dark:text-sky-300/80",
        dotClass: "bg-sky-500 dark:bg-sky-300/80",
      };
    case "waiting":
      return { label: "Waiting", colorClass: "text-muted-foreground", dotClass: "bg-muted-foreground" };
    case "input":
      return {
        label: "Awaiting Input",
        colorClass: "text-indigo-600 dark:text-indigo-300/90",
        dotClass: "bg-indigo-500 dark:bg-indigo-300/90",
      };
    case "approval":
      return {
        label: "Pending Approval",
        colorClass: "text-amber-600 dark:text-amber-300/90",
        dotClass: "bg-amber-500 dark:bg-amber-300/90",
      };
    case "failed":
      return {
        label: "Failed",
        colorClass: "text-red-600 dark:text-red-300/90",
        dotClass: "bg-red-500 dark:bg-red-300/90",
      };
    case "done":
      return {
        label: "Completed",
        colorClass: "text-emerald-600 dark:text-emerald-300/90",
        dotClass: "bg-emerald-500 dark:bg-emerald-300/90",
      };
    case "idle":
      return null;
  }
}

type ThreadLink = Extract<TaskLink, { kind: "t3_thread" }>;

/** What a thread is called: its title now, else the one its link keeps (or was given). Null when neither is known. */
export const threadTitle = (link: ThreadLink): string | null =>
  link.snapshot?.title.trim() || link.label?.trim() || null;

/** Settled or archived threads are finished with. Without a snapshot we can't tell, so it counts as active. */
export function isActiveThread(snapshot: T3ThreadSnapshot | null): boolean {
  return !snapshot?.settled && !snapshot?.archived;
}

const STATUS_RANK: Record<T3ThreadStatus, number> = {
  approval: 0,
  input: 0,
  failed: 0,
  working: 1,
  waiting: 2,
  done: 3,
  idle: 3,
};

function threadRank(snapshot: T3ThreadSnapshot | null): number {
  if (!snapshot) return 3;
  if (snapshot.archived) return 5;
  if (snapshot.settled) return 4;
  return STATUS_RANK[snapshot.status];
}

const activityMs = (snapshot: T3ThreadSnapshot | null) => {
  const ms = snapshot?.lastActivityAt ? Date.parse(snapshot.lastActivityAt) : Number.NaN;
  return Number.isFinite(ms) ? ms : 0;
};

/**
 * Orders links for display. T3 threads gather at the first thread's position, sorted by what needs
 * the user (attention, working, waiting, finished, then settled and archived), most recent first.
 * Other links keep their order.
 */
export function orderLinks(links: ReadonlyArray<TaskLink>): TaskLink[] {
  const threads = links.filter((link): link is ThreadLink => link.kind === "t3_thread");
  if (threads.length < 2) return [...links];
  const sorted = threads.toSorted(
    (a, b) => threadRank(a.snapshot) - threadRank(b.snapshot) || activityMs(b.snapshot) - activityMs(a.snapshot),
  );
  const first = links.indexOf(threads[0]!);
  const others = links.filter((link) => link.kind !== "t3_thread");
  return [...others.slice(0, first), ...sorted, ...others.slice(first)];
}

/** Whether the link belongs in the Sessions section rather than Links. */
export const isSessionLink = (link: TaskLink): link is ThreadLink | SessionLink =>
  link.kind === "t3_thread" || link.kind === "agent_session";

/** Session rows shown before "Show N more". */
export const SESSION_PREVIEW_COUNT = 3;

export interface LinkGroups {
  /** The Sessions section: T3 threads (needing attention first), then the sessions that aren't folded into a thread. */
  sessionRows: Array<ThreadLink | SessionLink>;
  /** Claude Code sessions in each thread's menu, by thread link id, newest first. */
  folded: Map<string, SessionLink[]>;
  /** The Links section: PRs, then issues, tickets and other URLs. */
  links: PlainLink[];
}

/** A link that isn't a session: those have their own section. */
export type PlainLink = Exclude<TaskLink, { kind: "t3_thread" | "agent_session" }>;

const LINK_KIND_ORDER: Record<PlainLink["kind"], number> = { pr: 0, issue: 1, ticket: 2, url: 3 };

const createdMs = (link: TaskLink) => {
  const ms = Date.parse(link.createdAt);
  return Number.isFinite(ms) ? ms : 0;
};

/**
 * Splits a task's links into the Sessions and Links sections. A Claude Code session folds into the menu of a thread:
 * sessions don't say which one, but an agent links its thread and its session together, so it is the newest thread
 * linked at or before the session. One linked before every thread goes to the oldest thread (the agent may link its
 * session first), so a task with one thread folds all of them. Sail's sessions stay rows, as they run headless
 * and never in a thread.
 */
export function groupLinks(links: ReadonlyArray<TaskLink>): LinkGroups {
  const threads = orderLinks(links.filter((link) => link.kind === "t3_thread")).filter(
    (link): link is ThreadLink => link.kind === "t3_thread",
  );
  const threadsByAge = threads.toSorted((a, b) => createdMs(b) - createdMs(a));
  const sessions = links
    .filter((link): link is SessionLink => link.kind === "agent_session")
    .toSorted((a, b) => createdMs(b) - createdMs(a));
  const folded = new Map<string, SessionLink[]>();
  const rows: SessionLink[] = [];
  for (const session of sessions) {
    const owner =
      session.ref.harness === "claude-code" && !isSailSession(session)
        ? (threadsByAge.find((thread) => createdMs(thread) <= createdMs(session)) ?? threadsByAge.at(-1))
        : undefined;
    if (!owner) rows.push(session);
    else folded.set(owner.id, [...(folded.get(owner.id) ?? []), session]);
  }
  return {
    sessionRows: [...threads, ...rows],
    folded,
    links: links
      .filter((link): link is PlainLink => !isSessionLink(link))
      .toSorted((a, b) => LINK_KIND_ORDER[a.kind] - LINK_KIND_ORDER[b.kind]),
  };
}

/** The first rows of a group, and how many "Show N more" would reveal. */
export function previewRows<T>(rows: ReadonlyArray<T>, expanded: boolean): { shown: T[]; hidden: number } {
  if (expanded || rows.length <= SESSION_PREVIEW_COUNT) return { shown: [...rows], hidden: 0 };
  return { shown: rows.slice(0, SESSION_PREVIEW_COUNT), hidden: rows.length - SESSION_PREVIEW_COUNT };
}

/** Model is only worth showing when the task's threads don't all use the same one. */
export function threadModelsDiffer(links: ReadonlyArray<TaskLink>): boolean {
  const models = new Set(
    links.flatMap((link) => (link.kind === "t3_thread" && link.snapshot?.model ? [link.snapshot.model] : [])),
  );
  return models.size > 1;
}

/** Details that tell one linked thread from another, without the (client-ticking) relative time. */
export function threadDetails(snapshot: T3ThreadSnapshot | null, { showModel }: { showModel: boolean }): string[] {
  if (!snapshot) return [];
  return [
    snapshot.archived ? "Archived" : snapshot.settled ? "Settled" : null,
    snapshot.branch ?? null,
    showModel ? (snapshot.model ?? null) : null,
  ].filter((part): part is string => part !== null);
}

/** How old a PR's last read is, as the row shows it: "checked 23s ago". Nothing for a link that was never read. */
export function checkedAgoLabel(syncedAt: string | null, nowMs: number): string | null {
  const at = syncedAt ? Date.parse(syncedAt) : Number.NaN;
  if (Number.isNaN(at)) return null;
  const seconds = Math.max(0, Math.floor((nowMs - at) / 1000));
  if (seconds < 5) return "checked just now";
  if (seconds < 60) return `checked ${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `checked ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `checked ${hours}h ago` : `checked ${Math.floor(hours / 24)}d ago`;
}

/** The checks wait's tooltip (`checksWaitText` says until when). */
export const CHECKS_WAIT_WHY =
  "GitHub reports no checks for a moment after a push, so Sail waits in case they haven't started.";

/**
 * An open PR's review state in words, for the card chip's tooltip and the panel's "Review required" hint: "Approved",
 * "Changes requested", or "Needs approval" with the unresolved threads that may be holding it back
 * (`approvalBlockText`). Null for a closed or merged PR, or one with no review decision.
 */
export function prReviewLine(snapshot: PrSnapshot | null | undefined): string | null {
  if (!snapshot || (snapshot.state !== "open" && snapshot.state !== "draft")) return null;
  switch (snapshot.reviewDecision) {
    case "approved":
      return "Approved";
    case "changes_requested":
      return "Changes requested";
    case "review_required":
      // approvalBlockText reads only open PRs; a draft isn't asking for a review yet.
      return approvalBlockText(snapshot) ?? "Needs approval";
    default:
      return null;
  }
}

/**
 * That GitHub won't merge an open PR whose checks passed, for the panel's row and the card chip's tooltip: with what may
 * be why when the PR has unresolved threads. Null when the review line gives the reason (`prReviewLine`).
 */
export function mergeBlockedLine(snapshot: PrSnapshot | null | undefined): string | null {
  if (snapshot?.state !== "open" || snapshot.checks !== "passing" || snapshot.mergeState !== "blocked") return null;
  if (snapshot.reviewDecision === "review_required" || snapshot.reviewDecision === "changes_requested") return null;
  const threads = snapshot.unresolvedThreads ?? 0;
  const why = threads > 0 ? `: ${threads} unresolved review thread${threads === 1 ? "" : "s"}` : "";
  return `GitHub is blocking the merge${why}`;
}
