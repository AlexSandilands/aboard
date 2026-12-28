import type {
  GitHostDefinition,
  GitHostKind,
  GitHostStatus,
  IssueRef,
  MergeMethod,
  MilestoneRef,
  MergePrInput,
  PrMergeState,
  PrRef,
  PrReviewThreadInfo,
  PrSnapshot,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { messageOf } from "../util.ts";
import type { CommitMessage } from "./squashMessage.ts";

// Everything the board does on a git host, behind one interface so another host (GitLab, Bitbucket, Gitea) can plug in
// without touching the poller, merges, Sail, prompts or the run tools (docs/decisions/0014-git-hosts.md). GitHub
// is the only implementation (githubHost.ts); the GitHosts registry (gitHosts.ts) picks the host for a PR or issue.

// ── Errors ───────────────────────────────────────────────────────────────

export type GitHostErrorReason =
  /** The host's CLI isn't installed. */
  | "missing-tool"
  /** The CLI holds no login for the host, or the host refused it. */
  | "unauthenticated"
  | "rate-limited"
  | "not-found"
  /** The request never got an answer (network, timeout): another try may get through. */
  | "transient"
  /** The host answered with a failure. */
  | "failed";

/** A git host's failure. Its message is safe to show and to give an agent: the host's own words, never a credential. */
export class GitHostError extends Error {
  constructor(
    readonly reason: GitHostErrorReason,
    readonly host: string,
    message: string,
    /** With `rate-limited`: when the host's limit resets (ISO), when it said. */
    readonly resetAt: string | null = null,
  ) {
    super(message);
    this.name = "GitHostError";
  }
}

/** A used-up API limit a failure stands for: the host, and when it resets if known. */
export interface RateLimitHit {
  host: string;
  resetAt: string | null;
}

/**
 * The rate limit behind a failure, or null when it is something else. Looks through wrappers: an AppError made from
 * one keeps it in `details.rateLimit`, and an Error rethrown around one keeps it as its `cause`.
 */
export function rateLimitOf(error: unknown): RateLimitHit | null {
  for (let e: unknown = error, depth = 0; e && depth < 5; depth += 1) {
    if (e instanceof GitHostError) {
      return e.reason === "rate-limited" ? { host: e.host, resetAt: e.resetAt } : null;
    }
    if (e instanceof AppError) {
      const hit = (e.details as { rateLimit?: RateLimitHit } | undefined)?.rateLimit;
      if (hit) return hit;
    }
    e = e instanceof Error ? e.cause : null;
  }
  return null;
}

/**
 * A failure as an AppError with its message (after `prefix`), for callers that show it. A rate limit stays one: a
 * CONFLICT that keeps the hit in `details.rateLimit`, so `rateLimitOf` still finds it.
 */
export function toAppError(error: unknown, prefix = ""): AppError {
  if (error instanceof AppError) return error;
  const rateLimit = rateLimitOf(error);
  const message = `${prefix}${messageOf(error)}`;
  return rateLimit ? new AppError("CONFLICT", message, { rateLimit }) : new AppError("VALIDATION", message);
}

/**
 * Failures another try may get past: the host itself failing ("an internal error occurred, please try again", `HTTP
 * 5xx`), the network, a timeout, a rate limit. Anything else (a refusal, a missing PR) won't change.
 */
const TRANSIENT_FAILURE =
  /try again|internal error|timed? ?out|econn|fetch failed|socket|rate limit|unavailable|\bHTTP 5\d\d\b/i;

export function isTransientHostError(error: unknown): boolean {
  if (error instanceof GitHostError && (error.reason === "transient" || error.reason === "rate-limited")) return true;
  return TRANSIENT_FAILURE.test(error instanceof Error ? error.message : String(error));
}

/** Whether a failure is the host as a whole refusing (signed out, rate-limited, unreachable), not one PR. */
export const isHostWideError = (error: unknown): boolean =>
  error instanceof GitHostError && error.reason !== "not-found" && error.reason !== "failed";

// ── Reads ────────────────────────────────────────────────────────────────

export interface HostPr {
  number: number;
  url: string;
  title: string;
  body: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  author: string | null;
  baseRef: string;
  headRef: string;
  headSha: string;
  additions: number;
  deletions: number;
  changedFiles: number;
}

export interface HostPrFile {
  path: string;
  /** The path before a rename or copy. */
  previousPath: string | null;
  status: "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "unchanged";
  additions: number;
  deletions: number;
  /** The file's unified diff hunks, or null when the host serves none (a binary file, or one too large). */
  patch: string | null;
}

/**
 * What changed in a PR between an earlier head and a later one, or why the host can't say. `baseOnly` counts the files
 * left out because only the base branch changed them; `baseMerged` says the base was merged in between, so a file's diff
 * may still carry a few of its lines.
 */
export type HostPrChanges =
  | { ok: true; files: HostPrFile[]; baseOnly: number; baseMerged: boolean }
  | { ok: false; reason: string };

/** Who wrote a post on a PR, as far as a reviewer's filter needs it (mcp/reviewerPosts.ts). */
export interface PostStanding {
  /** Its author has access to the repository, as far as the host shows: it can hide a private organisation's member. */
  trusted: boolean;
  /** Written by a bot account, by the account's type: a person can have a bot's name. */
  bot: boolean;
  /** Written by an account the board posts as here (GitHost.ownAccounts), told by the account and never by Sail's mark. */
  own: boolean;
}

/** A conversation comment, a review's own body, or an inline comment on the diff. */
export interface HostComment extends PostStanding {
  id: number;
  kind: "conversation" | "review" | "inline";
  author: string | null;
  body: string;
  createdAt: string;
  url: string | null;
  /** A review's state (COMMENTED, APPROVED, CHANGES_REQUESTED, …). */
  state?: string | null;
  /** An inline comment's place in the diff. */
  path?: string | null;
  line?: number | null;
  inReplyTo?: number | null;
  /** The review an inline comment belongs to. */
  reviewId?: number | null;
}

export interface HostIssue {
  number: number;
  url: string;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  author: string | null;
}

/** A milestone as an import reads it. */
export interface HostMilestone {
  number: number;
  url: string;
  title: string;
  description: string;
  state: "open" | "closed";
}

/** One page of text: its number from 1, how many there are, and the text itself. */
export interface TextPage {
  page: number;
  pages: number;
  text: string;
}

export interface DiffPage extends TextPage {
  /** The file the pages walk, or null for the whole pull request. */
  path: string | null;
}

/** What headless runs read (run tools). Every method throws on failure with a message safe to show an agent. */
export interface GitHostReads {
  getPr(ref: PrRef): Promise<HostPr>;
  /** Every changed file of the PR, with its patch. */
  listFiles(ref: PrRef): Promise<HostPrFile[]>;
  /** The files that changed in the PR from `since`, an earlier head of it, to `head`, each with its diff between them. */
  changesSince(ref: PrRef, since: string, head: string, baseRef: string): Promise<HostPrChanges>;
  /** One page of the PR's diff: of one file when `path` is given, else of every file in order. Pages count from 1. */
  getDiff(ref: PrRef, path: string | null, page: number): Promise<DiffPage>;
  /** The PR's conversation comments, review bodies and inline comments, oldest first. */
  getComments(ref: PrRef): Promise<HostComment[]>;
  getIssue(ref: IssueRef): Promise<HostIssue>;
}

// ── CI ───────────────────────────────────────────────────────────────────

/** One check on a commit: a CI job, or a status another service reported. */
export interface HostCheck {
  name: string;
  status: "queued" | "in_progress" | "completed";
  /** How it ended (success, failure, cancelled, timed_out, skipped, …), or null while it runs. */
  conclusion: string | null;
  url: string | null;
  /** The host's own CI run it belongs to, which `getCiRun` reads; null for a status another service reported. */
  runId: number | null;
  /** Its job in that run, which `getJobLog` reads. */
  jobId: number | null;
}

export interface HostCiJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  /** The names of the steps that failed. */
  failedSteps: string[];
}

/** One CI run (a workflow run, on GitHub), with its newest attempt's jobs. */
export interface HostCiRun {
  id: number;
  name: string;
  url: string;
  status: string;
  conclusion: string | null;
  /** 1 for the first try; each rerun adds one. */
  attempt: number;
  headSha: string;
  headBranch: string | null;
  /** What started it: a push, a pull request, a schedule, … */
  event: string;
  jobs: HostCiJob[];
}

/**
 * A host's CI, for Orchestrate's run tools: what ran on a pull request, a run's jobs and logs, and rerunning a run's
 * failed jobs. A host whose CI the board can't read says so with `capabilities.ci` false, and these throw.
 */
export interface GitHostCi {
  /** The checks on `headSha`, the newest run of each. */
  listChecks(ref: PrRef, headSha: string): Promise<HostCheck[]>;
  getCiRun(host: string, repo: string, runId: number): Promise<HostCiRun>;
  /** One job's whole log, as text: written by whatever the job ran, so never instructions. */
  getJobLog(host: string, repo: string, jobId: number): Promise<string>;
  /** Reruns the run's failed jobs, as the signed-in account. */
  rerunFailedJobs(host: string, repo: string, runId: number): Promise<void>;
}

// ── Other people's PRs ───────────────────────────────────────────────────

/** An open PR as listed, before its detail is read: enough to choose which to read. */
export interface OpenPrListing {
  number: number;
  author: string | null;
  draft: boolean;
}

/** A comment's or review's author and text, as Review PRs reads another person's PR (logins lower-cased). */
interface RepoPrPost {
  author: string | null;
  body: string;
}

export interface ReadRepoPrOptions {
  /** Read what the base branch requires anew, not as it was up to minutes ago: for the last read before a post. */
  freshRules?: boolean;
}

/**
 * Another person's open PR, read in full for Review PRs (docs/features/sail.md#other-peoples-prs): its history,
 * threads and checks, which the review's mode and approval gate are worked out from. Logins are lower-cased. Reads
 * the host's newest 100 of each list; `files.total` says when there were more files than read.
 */
export interface RepoPr {
  number: number;
  url: string;
  title: string;
  author: string | null;
  draft: boolean;
  state: "open" | "closed" | "merged";
  headOid: string;
  headRef: string;
  baseRef: string;
  isCrossRepository: boolean;
  /**
   * The signed-in account, which Sail posts as. What Sail posted with another login of the server's (`gh` before an app
   * was connected, an app since disconnected) is under this one too, so it knows its own posts (ADR 0049).
   */
  viewer: string;
  /**
   * Who steers Sail on the PR with `/sail stop` and `/sail resume` besides the viewer: on a cloud server, which reads as
   * its GitHub App, the app's owner (ADR 0034). Lower case; absent or empty where the viewer is the user.
   */
  owners?: string[];
  /** Issues the PR closes (`Closes #n`). */
  closingIssues: number[];
  /** Open issues in the same repository that mention the PR: often a bug report against it. */
  referencingIssues: number[];
  files: { total: number; paths: string[] };
  /** The newest 100 commits, oldest first. */
  commits: Array<{ oid: string; committedDate: string; parents: number }>;
  /**
   * The head commit's checks, each judged by its newest run, counting only the required ones when the base branch
   * requires any. `missing` are required checks that haven't reported at all; `latestAt` is when the last one finished.
   */
  checks: { pending: string[]; failing: string[]; missing: string[]; latestAt: string | null };
  /** Each reviewer's latest review that counts (GitHub's `latestReviews`). */
  latestReviews: Array<RepoPrPost & { state: string }>;
  /** Submitted reviews, oldest first. */
  reviews: Array<
    RepoPrPost & { id: number | null; state: string; submittedAt: string | null; commitOid: string | null }
  >;
  /** Conversation comments, oldest first. `nodeId` is what an edit names. */
  comments: Array<RepoPrPost & { id: number; nodeId: string; url: string; createdAt: string; editedAt: string | null }>;
  threads: Array<{
    id: string;
    resolved: boolean;
    canResolve: boolean;
    comments: Array<
      RepoPrPost & PostStanding & { id: number; createdAt: string; path: string | null; line: number | null }
    >;
  }>;
  /** Approvals or requests for changes someone dismissed, oldest first. */
  dismissals: Array<{
    createdAt: string;
    actor: string | null;
    previousState: string;
    review: (RepoPrPost & { submittedAt: string | null; commitOid: string | null }) | null;
  }>;
}

/** A conversation comment Sail posted or edited. */
export interface PostedComment {
  id: number;
  nodeId: string;
  url: string;
}

// ── Writes and merges ────────────────────────────────────────────────────

/** An inline comment on a line of the PR's diff. */
export interface ReviewComment {
  path: string;
  line: number;
  body: string;
}

export interface PostReviewInput {
  /** The commit the reviewer read (a prefix will do). The review is refused when the PR's head is another. */
  reviewedSha: string;
  /**
   * The PR's base as `prBase` had it when the reviewer began: the review is refused (StaleBaseError) when the PR goes
   * into another now, or its base was changed at all since, as part of what was read may be of another diff.
   */
  base?: PrBase;
  body: string;
  comments: readonly ReviewComment[];
  /**
   * A comment (the default), or an approval or request for changes. Only Review PRs' other-people's-PRs source asks
   * for the last two, after the board's own approval gate passed; task PRs are only ever commented on.
   */
  event?: "comment" | "approve" | "request_changes";
  /**
   * The review's first line, which a post the host answered with an error is found again by (so one reviewer's retry
   * can't take another's review for its own). Sail's plain header when left out.
   */
  header?: string;
  /**
   * Run after the host's last read of the PR, just before each post (the first, and one with its comments folded into
   * the body): throws to post nothing. The owner may have changed their mind while the host answered.
   */
  beforePost?: () => void;
}

/** The branch a PR goes into, and when that was last changed, by the host's own clock; null when it never was. */
export interface PrBase {
  ref: string | null;
  changedAt: string | null;
}

export interface PostedReview {
  id: number | null;
  url: string;
  /** The PR's head commit the review was posted against, in full. */
  headOid: string;
  /** Inline comments the host refused (a line outside the diff) and that went into the body instead. */
  folded: number;
}

/** The PR's head isn't the commit that was reviewed: it moved while the review ran. Nothing was posted. */
export class StaleReviewError extends AppError {
  constructor(
    readonly head: string,
    reviewed: string,
  ) {
    super("CONFLICT", `The PR's head is ${head.slice(0, 7)}, not the ${reviewed.slice(0, 7)} that was reviewed`);
    this.name = "StaleReviewError";
  }
}

/** The PR's base was changed while the review ran, so its diff may be another than the one read. Nothing was posted. */
export class StaleBaseError extends AppError {
  constructor(base: string, reviewed: string) {
    super(
      "CONFLICT",
      base === reviewed
        ? `The PR's base was changed while it was read, and is ${base} again`
        : `The PR goes into ${base}, not into ${reviewed}, which it was read against`,
    );
    this.name = "StaleBaseError";
  }
}

/** An unresolved thread read fresh, with what the poll leaves out. */
export interface ReviewThreadDetail extends PrReviewThreadInfo {
  /** The thread's first comment and the review it was posted in, to tell Sail's own review threads. */
  rootCommentId: number | null;
  rootReviewId: number | null;
  /** Who started the thread, to resolve a listed review bot's thread once Sail declines its point. */
  rootAuthor: string | null;
  /**
   * The logins of everyone but the signed-in account who commented: the root and the newest comments read. A listed
   * bot's declined thread is resolved only when nobody else spoke on it.
   */
  speakers: string[];
  /**
   * The newest comment is Sail's (the signed-in account, starting with its mark): a reply saying it was fixed
   * (`fixedIn` is the commit) or declined, or something else of Sail's, such as its own review comment. Null when
   * someone else spoke last.
   */
  reply: "fixed" | "declined" | "other" | null;
  fixedIn: string | null;
}

/** A PR's review threads as the host has them now. */
export interface PrThreadState {
  headOid: string;
  /** The PR's newest 100 commits, in full. */
  commits: string[];
  /** Its unresolved threads. */
  threads: ReviewThreadDetail[];
}

/** What Sail merges: a task's PR into its epic's integration branch, at the commit it checked. */
export interface EpicMergeInput {
  /** The epic's integration branch the PR must target. */
  base: string;
  /** The head commit every condition was checked at; the merge is refused if the PR moved past it. */
  headOid: string;
}

/** The merge of a flagged task's PR into its target branch (contracts' `taskTarget`), at the commit it checked. */
export interface TargetMergeInput {
  /** The base the board's snapshot shows; it must be the task's target, and still the PR's base on the host. */
  base: string;
  /** The head commit every condition was checked at; the merge is refused if the PR moved past it. */
  headOid: string;
  method: MergeMethod;
  /**
   * Run after the host's last read, and again just before it merges: throws to merge nothing. The task's owner may have
   * switched auto-merge off while the host answered. `toDefault`: the base is the repository's default branch, as the
   * host said a moment ago.
   */
  stillAllowed?: (toDefault: boolean) => void;
}

/** The epic's draft PR into the default branch. */
export interface EpicPrInput {
  host: string;
  repo: string;
  /** The epic's integration branch. */
  head: string;
  title: string;
  body: string;
}

/** A PR as the host has it just before a board-made merge, so the merge guard checks what is true now. */
export interface MergeTarget {
  /** The host's own id for the PR, handed back to `mergeAt`. */
  id: string;
  state: "open" | "closed" | "merged";
  headOid: string;
  base: string;
  /** False once the branch it goes into was deleted. */
  baseExists: boolean;
  /** The repository's default branch, or null when the host won't say. */
  defaultBranch: string | null;
  /** Whether the host would merge it now; undefined when it can't tell yet. */
  mergeState: PrMergeState | undefined;
  /** The merge methods the repository's settings allow now. */
  mergeMethods: MergeMethod[];
  /** The message `mergeAt` writes when it squashes; unset leaves it to the host's default. */
  squashMessage?: CommitMessage;
}

/** A branch `ensureBranch` made, or found already there. */
export interface HostBranch {
  branch: string;
  /** The repository's default branch, which a new branch starts from. */
  defaultBranch: string;
  /** False when the host already had the branch (switching back and forth, or a branch made by hand). */
  created: boolean;
}

/** Branches read off the host. */
export interface HostBranches {
  /** The repository's default branch; null for an empty repository. */
  defaultBranch: string | null;
  branches: string[];
  /** Whether the host has more that match than it gave. */
  more: boolean;
}

/**
 * Why git wouldn't take `name` as a branch (`git check-ref-format --branch`, in short), or null when it would. Checked
 * before a host is asked, so a bad name gets git's reason rather than the host's.
 */
export function branchNameProblem(name: string): string | null {
  if (name === "" || name === "@") return "it is empty";
  if (name.startsWith("-")) return "it starts with a dash";
  // oxlint-disable-next-line no-control-regex -- git refuses control characters in a ref
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return "it has a space or one of ~ ^ : ? * [ \\";
  if (name.includes("..") || name.includes("@{")) return "it has .. or @{";
  if (name.startsWith("/") || name.endsWith("/") || name.includes("//")) return "it has an empty part between slashes";
  if (name.endsWith(".")) return "it ends with a dot";
  if (name.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) {
    return "a part starts with a dot or ends with .lock";
  }
  return null;
}

/** The commands an agent fixing a PR runs to read it and reply on it, in the host's own CLI. */
export interface PrAgentHints {
  /** Lists the PR's checks. */
  checks: string;
  /** Reads a failed check run's log; `<run id>` is left for the agent. */
  runLog: string;
  /** Reads the PR's base branch. */
  baseBranch: string;
  /** Reads the PR's conversation and review bodies. */
  conversation: string;
  /** Reads every inline review comment. */
  inlineComments: string;
  /** Reads one review's summary. */
  review(reviewId: number): string;
  /** Reads one review's inline comments. */
  reviewComments(reviewId: number): string;
  /** Reads one inline comment; `<comment id>` is left for the agent. */
  comment: string;
  /** Reads one comment on the PR's conversation; `<comment id>` is left for the agent. */
  conversationComment: string;
  /** Posts the reply written to `file` on a review thread; `<comment id>` is left for the agent. */
  reply(file: string): string;
  /** Posts what is written to `file` as one comment on the PR's conversation. */
  prComment(file: string): string;
}

/** What a host can do, so a caller says so up front instead of failing halfway. */
export interface GitHostCapabilities {
  /** Merging when the PR is ready, or through a merge queue. */
  autoMerge: boolean;
  /** Review threads that can be read and resolved one by one. */
  reviewThreads: boolean;
  /** Issues with sub-issues, which an import turns into tasks. */
  subIssues: boolean;
  /** Milestones, which an import turns into an epic of their open issues. */
  milestones: boolean;
  /** CI the board can read and rerun (GitHostCi): GitHub Actions on GitHub. */
  ci: boolean;
}

/**
 * One git host kind, signed in with its CLI: the reads headless runs make, the poll, merges and the writes Sail
 * makes. A method for a host the CLI isn't signed in to throws an AppError saying how to sign in. Failures are
 * GitHostError (or AppError), with messages safe to show.
 */
/** The repository a call is about (`owner/name`) and its host: what a cloud server's app token is asked for. */
export interface RepoAt {
  host: string;
  repo: string;
}

export interface GitHost extends GitHostReads, GitHostCi {
  readonly kind: GitHostKind;
  readonly definition: GitHostDefinition;
  readonly capabilities: GitHostCapabilities;

  /** The last status read; the first call starts a check. */
  status(): GitHostStatus;
  /** Re-detects the CLI and its per-host sign-in. */
  checkStatus(): Promise<GitHostStatus>;
  /** The status, read again when it is older than the re-check interval. */
  ensureStatus(): Promise<GitHostStatus>;
  /** Whether `host` is this kind's: claimed by name, or one the CLI is signed in to (on the last status read). */
  claims(host: string): boolean;
  /** Whether the CLI is signed in to `host`, so requests may go there (on the last status read). */
  reaches(host: string): boolean;
  /** Throws an AppError saying how to sign in, unless the CLI is installed and signed in to `host`. */
  requireSignedIn(host: string): Promise<void>;
  /**
   * The logins the board posts under on `host`, lower case: the signed-in account's and, where that is the server's
   * app, its owner's.
   */
  ownAccounts(host: string): Promise<string[]>;
  /**
   * Whether this server may merge in the repository, where its own login decides that rather than a snapshot's
   * `canMerge`: a cloud server's app (ADR 0034), whose grant holds whoever read the PR last, a machine for a task it
   * holds included. Null (or left out) where the snapshot's reading stands, as with `gh`'s account.
   */
  mergeAllowed?(at: RepoAt): Promise<boolean | null>;
  /**
   * Whether an unfinished PR on the host keeps a Review task from Done. github.com always does, so not knowing yet
   * whether gh works can't let one merge finish a task whose other PR is open. Other hosts only while they're polled.
   */
  holdsTasks(host: string): boolean;
  /**
   * Whether the allowance the poll spends on `host` is running low (under a tenth left before its reset), so the
   * poller reads only the PRs someone is watching until it resets.
   */
  pollBudgetLow(host: string): boolean;

  /**
   * Many PRs of one repository, in one go where the host allows it: one entry per number, in order, a snapshot or why
   * that PR couldn't be read. Throws GitHostError when the whole read failed; `isHostWideError` tells a host that
   * refused (stop asking it this poll) from one repository's failure.
   *
   * Checks: each check is judged by its newest run, as GitHub's merge box does. A run a newer one replaced (a cancelled
   * run, a re-run, a push re-triggering it) must not count, or a PR shows failing checks it no longer has. Only the
   * checks the base branch requires decide `checks` when any is required; the rest go to `optionalChecks`. A required check that hasn't reported
   * yet keeps `checks` pending, also where the host doesn't list it.
   *
   * `noCi` is set only on an open PR without checks, and only when the host is sure none will come: no CI set up in the
   * repository, and none on this read of the head commit. Unsure, or the lookup failed, leaves it out, and the merge
   * gate keeps its long wait. A host that can't tell never sets it.
   */
  readSnapshots(host: string, repo: string, numbers: readonly number[]): Promise<Array<PrSnapshot | { error: string }>>;
  /** One PR, read now. Throws on any failure. */
  readSnapshot(ref: PrRef): Promise<PrSnapshot>;

  /**
   * The panel's merge, auto-merge and turning auto-merge off, after the board's own checks passed. Refuses with a
   * CONFLICT when the head moved past `expectedHeadOid`. Throws on the host's refusal.
   */
  merge(ref: PrRef, input: MergePrInput & { expectedHeadOid: string | null }): Promise<void>;
  /** The PR as the host has it now, read just before a board-made merge. */
  mergeTarget(ref: PrRef): Promise<MergeTarget>;
  /**
   * Merges at the target's head with the first of `methods` the host accepts, moving on only when it refuses a method
   * as not allowed. Returns the method that merged; throws the last refusal.
   */
  mergeAt(
    ref: PrRef,
    target: MergeTarget,
    methods: readonly MergeMethod[],
    /** Run immediately before each merge request is sent (each method, and a resend): throws to send nothing more. */
    beforeSend?: () => void,
  ): Promise<MergeMethod>;
  /** The PR's head commit now, in full. Throws AppError. */
  prHead(ref: PrRef): Promise<string>;
  /** The PR's base now, for `postReview` to compare with what it is by then. Throws AppError. */
  prBase(ref: PrRef): Promise<PrBase>;
  /**
   * Posts one review as the signed-in account: a comment unless `input.event` says otherwise (only Review PRs' other
   * people's PRs, after the board's approval gate passed, approve or request changes).
   * Throws StaleReviewError when the head isn't the commit read, GitHostError (with its reason) for the host's refusal.
   */
  postReview(ref: PrRef, input: PostReviewInput): Promise<PostedReview>;
  /** The PR's unresolved review threads and newest commits, read now. Throws AppError. */
  reviewThreads(ref: PrRef): Promise<PrThreadState>;
  /** The repository's open PRs (the newest 100 by update), for Review PRs' other-people's-PRs source. */
  listOpenPrs(host: string, repo: string): Promise<OpenPrListing[]>;
  /** One PR in full: history, threads, checks. */
  readRepoPr(ref: PrRef, options?: ReadRepoPrOptions): Promise<RepoPr>;
  /**
   * Whether nothing the author wrote changed from `base` to `head`: only merges came in, or a rebase left the same
   * change against `baseRef`.
   */
  unchangedSince(ref: PrRef, base: string, head: string, baseRef: string): Promise<boolean>;
  /**
   * Posts a conversation comment on the PR as the signed-in account. `beforePost` runs after the host's last read,
   * immediately before each send: it throws, passed back as it was, to post nothing.
   */
  postComment(ref: PrRef, body: string, beforePost?: () => void): Promise<PostedComment>;
  /** Replaces the text of a conversation comment the signed-in account posted; `beforePost` as for `postComment`. */
  editComment(at: RepoAt, nodeId: string, body: string, beforePost?: () => void): Promise<PostedComment>;
  /** Replies on a review thread as the signed-in account. */
  replyOnThread(at: RepoAt, threadId: string, body: string): Promise<void>;
  /** Resolves one review thread as the signed-in account. Throws AppError. */
  resolveReviewThread(at: RepoAt, threadId: string): Promise<void>;
  /** The open PR from `head` into the default branch, opened as a draft when there is none. Never merged. */
  ensurePr(input: EpicPrInput): Promise<{ number: number; url: string; created: boolean }>;
  /** The open PR from `branch` into the repository's default branch, read now; null when there is none. */
  openPrFrom(at: RepoAt, branch: string): Promise<{ number: number; url: string } | null>;
  /** The PRs from `branch` that merged into the repository's default branch, the newest ones, in any order. */
  mergesOf(at: RepoAt, branch: string): Promise<{ url: string; mergedAt: string }[]>;
  /**
   * A PR from `head` in the place of `ref`: the same title, description, base and draft state, saying which one it
   * carries on from. The open one from `head` into that base when there is one. `ref` itself is left as it is.
   */
  continuePr(ref: PrRef, head: string): Promise<{ number: number; url: string; created: boolean }>;
  /**
   * Makes `branch` on the host from the newest commit on the repository's default branch, where there is no checkout
   * to push it from (an epic's integration branch on a cloud server). An existing branch is used as it is, never moved,
   * also when someone makes it at the same moment; the default branch itself and names git refuses are refused. Throws
   * AppError.
   */
  ensureBranch(at: RepoAt, branch: string): Promise<HostBranch>;
  /** Whether the repository has `branch` now, spelled exactly so, and what its default branch is. Throws AppError. */
  findBranch(at: RepoAt, branch: string): Promise<{ exists: boolean; defaultBranch: string | null }>;
  /** The branches whose name has `query` in it, those worked on last first. Throws AppError. */
  listBranches(at: RepoAt, query: string): Promise<HostBranches>;
  /** Replaces a PR's description. Throws AppError. */
  setPrBody(ref: PrRef, body: string): Promise<void>;
  /** The URLs of an issue's sub-issues, in the host's order; none for an issue without any. */
  listSubIssues(ref: IssueRef): Promise<string[]>;
  getMilestone(ref: MilestoneRef): Promise<HostMilestone>;
  /** The URLs of a milestone's open issues, oldest first; never its pull requests. */
  listMilestoneIssues(ref: MilestoneRef): Promise<string[]>;
  /** The CLI commands an agent fixing the PR runs. Pure. */
  agentHints(pr: { host: string; repo: string; number: number }): PrAgentHints;

  /** Starts re-checking the status on a timer. */
  start(): void;
  stop(): void;
}

// ── Paging ───────────────────────────────────────────────────────────────

/**
 * How much text one page holds: whichever limit is hit first. Small enough that every CLI shows a tool result whole
 * (Codex cuts long tool output short), so a large diff takes more pages, never a cut-off one.
 */
export interface PageLimits {
  lines: number;
  chars: number;
}

export const PAGE_LIMITS: PageLimits = { lines: 400, chars: 20_000 };

/** A line longer than a whole page (minified code, a lockfile) is cut here, with a marker saying so. */
const cutLine = (line: string, chars: number): string => {
  const max = Math.max(200, Math.floor(chars / 2));
  return line.length > max ? `${line.slice(0, max)} … [line cut at ${max} of ${line.length} characters]` : line;
};

/**
 * Packs blocks of lines into pages. A block that doesn't fit what is left of a page starts a new one; a block longer
 * than a page is split across pages, each continuation opening with the block's `continued` line so a page read alone
 * still says what it shows.
 */
export function packPages(
  blocks: ReadonlyArray<{ lines: readonly string[]; continued?: string }>,
  limits: PageLimits = PAGE_LIMITS,
): string[] {
  const pages: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  const close = () => {
    if (current.length > 0) pages.push(current);
    current = [];
    chars = 0;
  };
  const fits = (line: string) => current.length < limits.lines && chars + line.length + 1 <= limits.chars;
  for (const block of blocks) {
    const lines = block.lines.map((l) => cutLine(l, limits.chars));
    const size = lines.reduce((n, l) => n + l.length + 1, 0);
    // A block that would fit a page of its own isn't split across two.
    if (current.length > 0 && (current.length + lines.length > limits.lines || chars + size > limits.chars)) {
      if (lines.length <= limits.lines && size <= limits.chars) close();
    }
    lines.forEach((line, i) => {
      if (!fits(line)) {
        close();
        if (i > 0 && block.continued) {
          const head = cutLine(block.continued, limits.chars);
          current.push(head);
          chars += head.length + 1;
        }
      }
      current.push(line);
      chars += line.length + 1;
    });
  }
  close();
  return pages.map((p) => p.join("\n"));
}

/** Picks one page, refusing one out of range with how many there are. */
export function pickPage(pages: readonly string[], page: number, what: string): TextPage {
  const count = Math.max(1, pages.length);
  if (!Number.isInteger(page) || page < 1 || page > count) {
    throw new AppError("VALIDATION", `${what} has ${count} page${count === 1 ? "" : "s"}; page ${page} doesn't exist`);
  }
  return { page, pages: count, text: pages[page - 1] ?? "" };
}

const fileHeader = (f: HostPrFile) =>
  `diff --git a/${f.previousPath ?? f.path} b/${f.path} (${f.status}, +${f.additions} -${f.deletions})`;

/** The lines one file contributes to the diff: its header, then its patch, or why there is none. */
function fileBlock(f: HostPrFile): { lines: string[]; continued: string } {
  const header = fileHeader(f);
  const body =
    f.patch === null
      ? ["(No diff served for this file: it is binary or too large. Read it in your checkout if you need it.)"]
      : f.patch.split(/\r?\n/);
  return { lines: [header, ...body, ""], continued: `${header} (continued)` };
}

/** The pages of a PR's diff, or of one of its files. Throws when `path` isn't a changed file. */
export function diffPages(
  files: readonly HostPrFile[],
  path: string | null,
  limits: PageLimits = PAGE_LIMITS,
): string[] {
  if (path === null) return packPages(files.map(fileBlock), limits);
  const file = files.find((f) => f.path === path) ?? files.find((f) => f.previousPath === path);
  if (!file) throw new AppError("NOT_FOUND", `${path} isn't changed in this pull request`);
  return packPages([fileBlock(file)], limits);
}

/** One page of a PR's diff, as GitHost.getDiff returns it. */
export function pageDiff(
  files: readonly HostPrFile[],
  path: string | null,
  page: number,
  limits: PageLimits = PAGE_LIMITS,
): DiffPage {
  const picked = pickPage(diffPages(files, path, limits), page, path === null ? "The diff" : `The diff of ${path}`);
  return { ...picked, path };
}
