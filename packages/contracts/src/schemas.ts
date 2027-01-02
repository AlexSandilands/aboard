import { z } from "zod";
import { GitHostStatus } from "./gitHosts.ts";
import { SailStatus } from "./sail/sail.ts";
import { KeybindingOverrides } from "./keybindings.ts";
import { LabelHue } from "./labels.ts";
import {
  AgentHarness,
  AgentSessionRef,
  AgentSessionSnapshot,
  LinkMachine,
  TerminalOpenIn,
  TerminalSetting,
} from "./providers/agentSessions.ts";
import { ApprovingVersion, CameFrom, TaskGate } from "./access/approvals.ts";
import { MAX_BRANCH_NAME } from "./delivery.ts";
import { RunOn } from "./fleet/runOn.ts";
import { MachineName } from "./backup.ts";
import { ModelChoice } from "./providers/modelProfiles.ts";
import { TaskUsage } from "./usage.ts";
import { BoardOperationId, OperationModels, TaskOperationModels, TaskOperationModelsInput } from "./operations.ts";
import { ModelProfiles } from "./providers/modelProfiles.ts";
import { ModelTiers, SuggestedModel, SuggestedModelInput } from "./providers/modelTiers.ts";
import { InboxNotification, NotificationSettings, UpdateNotificationSettingsInput } from "./notifications.ts";
import { ProjectChecklist } from "./projectChecks.ts";
import { ProviderSettings } from "./providers/providers.ts";
import { SetupGuide } from "./setupGuide.ts";
import { TaskPrReviewers } from "./reviews/prReview.ts";
import { SignOff, SignOffRequest } from "./reviews/signOff.ts";
import { PlanSkillRef, ReviewSkillRef, TaskReview, TaskReviewSummary } from "./reviews/reviews.ts";
import { SavedViews } from "./savedViews.ts";
import { TicketRef, TicketSystem, TicketSystems } from "./ticketSystems.ts";
import { TimeZone } from "./timeZone.ts";

// ── Enums ────────────────────────────────────────────────────────────────

export const TaskStatus = z.enum(["backlog", "planned", "in_progress", "review", "done"]);
export type TaskStatus = z.infer<typeof TaskStatus>;

/**
 * TaskStatus for inputs. The first column used to be "idea"; agents with older instructions still send it, so
 * it is read as "backlog". Outputs never say "idea".
 */
export const TaskStatusInput = z.preprocess((value) => (value === "idea" ? "backlog" : value), TaskStatus);

export const TASK_STATUSES: ReadonlyArray<{ value: TaskStatus; label: string }> = [
  { value: "backlog", label: "Backlog" },
  { value: "planned", label: "Planned" },
  { value: "in_progress", label: "In Progress" },
  { value: "review", label: "Review" },
  { value: "done", label: "Done" },
];

/**
 * Why a task is closed, separate from its status. Set only by closing a task, which also moves it to Done;
 * moving the task out of Done clears it.
 */
export const TaskResolution = z.enum(["completed", "duplicate", "wont_do"]);
export type TaskResolution = z.infer<typeof TaskResolution>;

/** Resolutions that point at the task that delivered (or duplicates) the closed one. */
export const resolutionNeedsTask = (resolution: TaskResolution): boolean => resolution !== "wont_do";

/**
 * A task is a card with a plan; an epic groups child tasks. An epic has no plan, and its status follows its
 * children (see deriveEpicStatus). Epics don't nest.
 */
export const TaskKind = z.enum(["task", "epic"]);
export type TaskKind = z.infer<typeof TaskKind>;

/**
 * How an epic's tasks are delivered. `main`: each task opens a pull request to the default branch, which the user
 * merges. `integration`: the epic has a branch of its own; its tasks start from it and open their pull requests
 * against it, Sail merges those there, and the user merges the epic's pull request into the default branch.
 */
export const EpicDelivery = z.enum(["main", "integration"]);
export type EpicDelivery = z.infer<typeof EpicDelivery>;

export const StepStatus = z.enum(["todo", "in_progress", "done", "blocked", "skipped"]);
export type StepStatus = z.infer<typeof StepStatus>;

export const LinkKind = z.enum(["pr", "ticket", "t3_thread", "issue", "agent_session", "url"]);
export type LinkKind = z.infer<typeof LinkKind>;

export const PROJECT_ICON_COLORS = [
  "gray",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
] as const;
export const ProjectIconColor = z.enum(PROJECT_ICON_COLORS);
export type ProjectIconColor = z.infer<typeof ProjectIconColor>;

/** Edge length, in px, that uploaded icon images are resampled to. */
export const PROJECT_ICON_IMAGE_SIZE = 128;
/** Longest accepted image icon data URL (~96 KB of base64). */
export const PROJECT_ICON_IMAGE_MAX_LENGTH = 128_000;

export const ProjectIcon = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("lucide"),
    name: z
      .string()
      .max(64)
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
    color: ProjectIconColor,
  }),
  z.object({ kind: z.literal("emoji"), emoji: z.string().trim().min(1).max(32) }),
  z.object({
    kind: z.literal("monogram"),
    text: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^[\p{L}\p{N}][\p{L}\p{N}\p{M}\u200c\u200d]*$/u),
    color: ProjectIconColor,
  }),
  // Inline so icons travel with the project row over REST/SSE with no file route or cleanup. The
  // picker downscales to PROJECT_ICON_IMAGE_SIZE, so the cap only stops oversized hand-made values.
  // Raster only: SVG can carry script and isn't needed once the image has been resampled.
  z.object({
    kind: z.literal("image"),
    dataUrl: z
      .string()
      .max(PROJECT_ICON_IMAGE_MAX_LENGTH)
      .regex(/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/),
  }),
]);
export type ProjectIcon = z.infer<typeof ProjectIcon>;

/** An image file found in a project's folder that the icon picker offers. `path` is relative to the folder, with "/". */
export const IconCandidate = z.object({
  path: z.string(),
  name: z.string(),
  bytes: z.number().int().nonnegative(),
});
export type IconCandidate = z.infer<typeof IconCandidate>;

const IsoDate = z.string();

// ── Entities ─────────────────────────────────────────────────────────────

/**
 * On a board in the cloud, where a project with no repository is: the machine its folder is on and the folder there,
 * which together are its key (docs/features/cortex.md#projects-by-machine-and-folder).
 */
export const ProjectOnMachine = z.object({
  /** The machine's id on the board (`machines`); kept when the machine is removed, which the board then says. */
  machineId: z.string().min(1),
  /** The folder's absolute path on that machine, as its runner read it. */
  folder: z.string().min(1).max(1024),
  /**
   * The address of a git remote the folder has gained since (`github.com/owner/repo`), as its machine told of it: the
   * board keys the project by it once it can (docs/features/cortex.md#adding-a-folder). Null (or absent) while none has
   * been seen. Set by the board only; one given on create or update is ignored.
   */
  remote: z.string().nullable().optional(),
});
export type ProjectOnMachine = z.infer<typeof ProjectOnMachine>;

export const Project = z.object({
  id: z.string(),
  title: z.string(),
  workspaceRoot: z.string().nullable(),
  workspaceKey: z.string().nullable(),
  /**
   * The address of its repository, `github.com/owner/repo` (repositoryAddressOf): read from the folder's git remote or
   * given. In the cloud it is the project's key (docs/features/cortex.md#projects-by-repository).
   */
  repository: z.string().nullable(),
  /**
   * In the cloud, a project with no repository: the machine and folder that are its key instead, and the only machine
   * its work runs on. Null (or absent) for every other project, General included.
   */
  onMachine: ProjectOnMachine.nullable().optional(),
  icon: ProjectIcon.nullable(),
  t3ProjectId: z.string().nullable(),
  /** Overrides the global review skill for this project's tasks; null inherits it. */
  reviewSkill: ReviewSkillRef.nullable(),
  /** Overrides the board's reviewer models (the subagent's and the board reviewer's) for this project's tasks; null inherits them. */
  reviewModel: ModelChoice.nullable(),
  /** Overrides the global planning skill for this project's bulk-planning sessions; null inherits it. */
  planSkill: PlanSkillRef.nullable(),
  /** Where its tasks run unless a task says otherwise: a connected machine's id, `any` or a list (runOn.ts); null for none. */
  runOn: z.string().nullable().optional(),
  /**
   * The branch its tasks start from and go into unless a task or its epic says otherwise (taskTarget); null (or absent)
   * for the repository's default branch. Only the owner sets it.
   */
  targetBranch: z.string().nullable().optional(),
  /**
   * What the project needs on a machine, checked there (projectChecks.ts); null until an agent proposed checks or the
   * user added one. Written only through `PUT /api/projects/:id/checklist`.
   */
  checklist: ProjectChecklist.nullable().optional(),
  position: z.string(),
  collapsed: z.boolean(),
  archivedAt: IsoDate.nullable(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
export type Project = z.infer<typeof Project>;

export const PlanStep = z.object({
  id: z.string(),
  phaseId: z.string(),
  title: z.string(),
  notes: z.string().nullable(),
  status: StepStatus,
  position: z.string(),
  startedAt: IsoDate.nullable(),
  completedAt: IsoDate.nullable(),
  updatedAt: IsoDate,
});
export type PlanStep = z.infer<typeof PlanStep>;

export const PlanPhase = z.object({
  id: z.string(),
  title: z.string(),
  position: z.string(),
  steps: z.array(PlanStep),
});
export type PlanPhase = z.infer<typeof PlanPhase>;

export const PrRef = z.object({ host: z.string(), repo: z.string(), number: z.number().int() });
export type PrRef = z.infer<typeof PrRef>;

/**
 * Whether an integration epic's branch has merged into the default branch. `by` says how the board knows: `pr` (its
 * PR from the branch shows merged) or `manual` (the user marked it). `pr` is the epic's PR from the branch, when one
 * is linked, merged or not. An epic is Done only once its tasks are and this is merged.
 */
export const IntegrationMerge = z.object({
  merged: z.boolean(),
  by: z.enum(["pr", "manual"]).nullable(),
  pr: PrRef.nullable(),
});
export type IntegrationMerge = z.infer<typeof IntegrationMerge>;

/** A GitHub issue. Shaped like a PR ref, since both live at `<host>/<owner>/<repo>/<kind>/<n>`. */
export const IssueRef = z.object({ host: z.string(), repo: z.string(), number: z.number().int() });
export type IssueRef = z.infer<typeof IssueRef>;

/** What was last read of a GitHub issue when it was imported. It isn't polled afterwards. */
export const IssueSnapshot = z.object({
  state: z.enum(["open", "closed"]),
  title: z.string(),
});
export type IssueSnapshot = z.infer<typeof IssueSnapshot>;

export const MergeMethod = z.enum(["squash", "merge", "rebase"]);
export type MergeMethod = z.infer<typeof MergeMethod>;

/** A review on a pull request, as the poll last read it. */
export const PrReviewInfo = z.object({
  /** GitHub's databaseId, as Sail's review runs record it. */
  id: z.number().int().nullable(),
  author: z.string().nullable(),
  state: z.enum(["approved", "changes_requested", "commented", "dismissed"]),
  submittedAt: IsoDate.nullable(),
  /** Written by the signed-in `gh` account, which is also the account Sail posts as. */
  own: z.boolean(),
  /** The author is an owner, member or collaborator of the repository. */
  trusted: z.boolean(),
  // The three below are optional so snapshots stored before they were read still parse. The body itself is never kept.
  /** The review has a summary. A reply on a review thread is an empty commented review. */
  hasBody: z.boolean().optional(),
  /** Its summary's first line carries Sail's mark (`isSailMarked`): Sail's, or a fix session's. */
  marked: z.boolean().optional(),
  /** The head commit the review was submitted on. */
  commitOid: z.string().nullable().optional(),
});
export type PrReviewInfo = z.infer<typeof PrReviewInfo>;

/** An inline review comment on a thread that isn't resolved. No body: the snapshot only says who wrote what when. */
export const PrReviewCommentInfo = z.object({
  id: z.number().int(),
  author: z.string().nullable(),
  createdAt: IsoDate,
  /** The review the comment was posted in (every inline comment is in one). */
  reviewId: z.number().int().nullable(),
  own: z.boolean(),
  trusted: z.boolean(),
});
export type PrReviewCommentInfo = z.infer<typeof PrReviewCommentInfo>;

/** A comment on the PR's conversation (not an inline one). No body: the snapshot only says who wrote what when. */
export const PrConversationCommentInfo = z.object({
  /** GitHub's databaseId. */
  id: z.number().int(),
  author: z.string().nullable(),
  createdAt: IsoDate,
  own: z.boolean(),
  trusted: z.boolean(),
  /** Its first line carries Sail's mark (`isSailMarked`): Sail's, or a fix session's. */
  marked: z.boolean(),
});
export type PrConversationCommentInfo = z.infer<typeof PrConversationCommentInfo>;

/**
 * A review thread that isn't resolved, as the poll reads it: no bodies. A thread whose newest comment is the signed-in
 * account's (Sail posts as the user) may be one Sail answered; Fix PRs reads it fresh to find out.
 */
export const PrReviewThreadInfo = z.object({
  /** GitHub's node id, which resolveReviewThread takes. */
  id: z.string(),
  /** Whether the signed-in account may resolve it. */
  canResolve: z.boolean(),
  /** The newest comment's databaseId, so a new comment makes the thread worth another look. */
  lastCommentId: z.number().int().nullable(),
  /** The newest comment is the signed-in account's. */
  ownLast: z.boolean(),
  /** The review the newest comment was posted in: one of Sail's own reviews is a point, not a reply. */
  lastReviewId: z.number().int().nullable(),
  /** Who wrote the newest comment ("" for a deleted account). Optional so snapshots stored before it was read still parse. */
  lastAuthor: z.string().nullable().optional(),
  /** The newest comment's author has repository access (owner, member or collaborator). */
  lastTrusted: z.boolean().optional(),
});
export type PrReviewThreadInfo = z.infer<typeof PrReviewThreadInfo>;

/** GitHub's `mergeStateStatus`, lowercased: what its merge box says about the PR right now. */
export const PrMergeState = z.enum([
  "clean",
  "unstable",
  "has_hooks",
  "blocked",
  "behind",
  "dirty",
  "draft",
  "unknown",
]);
export type PrMergeState = z.infer<typeof PrMergeState>;

/** Checks that aren't required to merge and haven't passed, kept out of `checks` once some are required. */
export const PrOptionalChecks = z.object({
  pending: z.number().int().nonnegative(),
  failing: z.number().int().nonnegative(),
});
export type PrOptionalChecks = z.infer<typeof PrOptionalChecks>;

export const PrSnapshot = z.object({
  state: z.enum(["open", "draft", "merged", "closed"]),
  title: z.string(),
  /**
   * The verdict on the head commit's checks. When the base branch requires some, only those count (as in GitHub's
   * merge box) and the rest are in `optionalChecks`; with none required, every check counts. Pending while a required
   * check hasn't reported, also when GitHub doesn't list it yet.
   */
  checks: z.enum(["passing", "failing", "pending", "none"]),
  /** Optional checks still running or failing, when some other checks are required. Absent when there are none. */
  optionalChecks: PrOptionalChecks.optional(),
  /** What GitHub's merge box says. Optional so snapshots stored before it was read still parse. */
  mergeState: PrMergeState.optional(),
  reviewDecision: z.enum(["approved", "changes_requested", "review_required"]).nullable(),
  mergeable: z.enum(["mergeable", "conflicting", "unknown"]),
  headRef: z.string().nullable(),
  /** The branch the PR merges into. Optional so snapshots stored before it was read still parse. */
  baseRef: z.string().nullable().optional(),
  /** The repository's default branch. Optional, as `baseRef`. */
  defaultBranch: z.string().optional(),
  /** The base branch is no longer there: GitHub closes the PR as it is deleted. Only ever true or absent. */
  baseRefGone: z.literal(true).optional(),
  /** When it merged, by the host. Optional, as `baseRef`. */
  mergedAt: IsoDate.optional(),
  /**
   * For a PR merged into another branch than the default one: when that branch itself first merged into the default
   * branch after it, as far as pull requests show it. The poller's (prPoller.ts), not a field of the PR.
   */
  reachedDefaultAt: IsoDate.optional(),
  /**
   * The PR took its task's work where that went when it merged: into its target branch, or straight into the default
   * one. The board's own (links.setSnapshot), kept from poll to poll, as the target can change afterwards.
   */
  tookWork: z.literal(true).optional(),
  updatedAt: IsoDate.nullable(),
  // Optional so snapshots stored by the gh poller, before merging existed, still parse.
  /** The method auto-merge is set to merge with, or null when auto-merge is off. */
  autoMerge: MergeMethod.nullable().optional(),
  /** Methods the repo allows, in GitHub's order. */
  mergeMethods: z.array(MergeMethod).optional(),
  /** Whether the repo lets auto-merge be turned on. */
  autoMergeAllowed: z.boolean().optional(),
  /** Whether the signed-in account can push to the repo, and so merge. */
  canMerge: z.boolean().optional(),
  headOid: z.string().nullable().optional(),
  /** Whether the head branch is in another repository (a fork), so not on the base repo's `origin`. */
  isCrossRepository: z.boolean().optional(),
  /** The newest reviews, oldest first. Optional, as below, so older snapshots still parse. */
  reviews: z.array(PrReviewInfo).optional(),
  /** Comments on the newest unresolved review threads the signed-in account didn't answer last, oldest first. */
  reviewComments: z.array(PrReviewCommentInfo).optional(),
  /** The newest unresolved review threads (of the last 30). */
  reviewThreads: z.array(PrReviewThreadInfo).optional(),
  /** How many of the threads read are unresolved: a repository can require them all resolved before a merge. */
  unresolvedThreads: z.number().int().nonnegative().optional(),
  /** The newest comments on the PR's conversation (of the last 10), oldest first. */
  conversationComments: z.array(PrConversationCommentInfo).optional(),
  /** When the head commit was committed: a conversation comment after it hasn't been answered by a push. */
  headCommittedAt: IsoDate.nullable().optional(),
  /**
   * The host shows no sign of CI in the repository or on the head commit, so "no checks" means there are none rather
   * than none yet. Only ever true or absent: absent is "not known", which keeps the long wait (checksWait.ts).
   */
  noCi: z.literal(true).optional(),
  /**
   * When the board first saw the PR at its current head. The board's own, not the host's: links.setSnapshot stamps it
   * and keeps it from poll to poll. In the snapshot so it goes with a held task and the web can show the checks wait.
   */
  headSeenAt: IsoDate.optional(),
});
export type PrSnapshot = z.infer<typeof PrSnapshot>;

/**
 * When the board saw each pull request fact begin, from one snapshot to the next (`nextPrChanges`): the merge, the
 * checks starting to fail, a conflict appearing, and the head moving from one commit to another. Server-side only,
 * for Sail's PR triggers; the snapshot alone can't say when a state began.
 */
export const PrChanges = z.object({
  merged: IsoDate.optional(),
  checksFailing: IsoDate.optional(),
  conflict: IsoDate.optional(),
  newHead: IsoDate.optional(),
  /** The last known checks and mergeability, kept across `pending` and `unknown`, which say nothing either way. */
  failing: z.boolean().optional(),
  conflicting: z.boolean().optional(),
});
export type PrChanges = z.infer<typeof PrChanges>;

/**
 * The PR changes after a new snapshot at `at`. A fact that became true is stamped; one that holds keeps its stamp.
 * The first snapshot (`prev` null: the PR was just linked, or the board was restored, which leaves snapshots out)
 * only records what is true, so a state the board finds already in place never counts as beginning. Pending checks
 * and unknown mergeability keep the last known state, so a push that re-runs failing checks, or GitHub recomputing
 * a conflict, isn't a new failure or conflict.
 */
export function nextPrChanges(
  prev: PrSnapshot | null,
  next: PrSnapshot | null,
  changes: PrChanges,
  at: string,
): PrChanges {
  if (!next) return changes;
  const out: PrChanges = { ...changes };
  const failing = next.checks === "pending" ? undefined : next.checks === "failing";
  const conflicting = next.mergeable === "unknown" ? undefined : next.mergeable === "conflicting";
  if (!prev) {
    if (failing !== undefined) out.failing = failing;
    if (conflicting !== undefined) out.conflicting = conflicting;
    return out;
  }
  // Rows from before these flags fall back to the previous snapshot.
  const wasFailing = changes.failing ?? prev.checks === "failing";
  const wasConflicting = changes.conflicting ?? prev.mergeable === "conflicting";
  if (next.state === "merged" && prev.state !== "merged") out.merged = at;
  if (failing !== undefined) {
    if (failing && !wasFailing) out.checksFailing = at;
    out.failing = failing;
  }
  if (conflicting !== undefined) {
    if (conflicting && !wasConflicting) out.conflict = at;
    out.conflicting = conflicting;
  }
  if (prev.headOid && next.headOid && prev.headOid !== next.headOid) out.newHead = at;
  return out;
}

export const T3ThreadRef = z.object({
  environmentId: z.string().min(1),
  threadId: z.string().min(1),
  /**
   * The connected machine whose T3 Code the thread runs in, for a thread started there for a task it holds. The board
   * never polls or messages such a thread itself: the machine does, and its status arrives with the task's changes.
   */
  machine: LinkMachine.optional(),
});
export type T3ThreadRef = z.infer<typeof T3ThreadRef>;

export const T3ThreadStatus = z.enum(["working", "waiting", "input", "approval", "failed", "done", "idle"]);
export type T3ThreadStatus = z.infer<typeof T3ThreadStatus>;

// Fields after `status` are optional so snapshots stored before they existed still parse.
export const T3ThreadSnapshot = z.object({
  title: z.string(),
  status: T3ThreadStatus,
  settled: z.boolean().optional(),
  archived: z.boolean().optional(),
  lastActivityAt: IsoDate.nullable().optional(),
  model: z.string().nullable().optional(),
  /** The CLI its agent is, which tells its own session from another's on the task; null for one the board doesn't know. */
  harness: AgentHarness.nullish().catch(null),
  branch: z.string().nullable().optional(),
});
export type T3ThreadSnapshot = z.infer<typeof T3ThreadSnapshot>;

const LinkBase = {
  id: z.string(),
  taskId: z.string(),
  url: z.string(),
  label: z.string().nullable(),
  syncedAt: IsoDate.nullable(),
  createdAt: IsoDate,
};

export const TaskLink = z.discriminatedUnion("kind", [
  z.object({ ...LinkBase, kind: z.literal("pr"), ref: PrRef.nullable(), snapshot: PrSnapshot.nullable() }),
  z.object({ ...LinkBase, kind: z.literal("ticket"), ref: TicketRef }),
  z.object({
    ...LinkBase,
    kind: z.literal("t3_thread"),
    ref: T3ThreadRef,
    snapshot: T3ThreadSnapshot.nullable(),
    /**
     * "followup" for a thread the user opened from the card after the task reached Review, to ask about the work:
     * the board never messages it. Absent on every other thread. Only the board sets it, never an agent.
     */
    role: z.literal("followup").nullish(),
    /**
     * A thread the board started to plan several tasks, linked to each (ADR 0064): the board never sends it a task's
     * work, though it counts as at work on them while it is busy. A field of its own, as a machine from before it
     * refuses a role it doesn't know. Only the board and its machines set it, never an agent.
     */
    planning: z.literal(true).nullish(),
  }),
  z.object({ ...LinkBase, kind: z.literal("issue"), ref: IssueRef, snapshot: IssueSnapshot.nullable() }),
  z.object({
    ...LinkBase,
    kind: z.literal("agent_session"),
    ref: AgentSessionRef,
    snapshot: AgentSessionSnapshot.nullable(),
    /** The Windows Terminal window the board started the session in, so it can bring it back; else absent. */
    window: z.string().nullish(),
  }),
  z.object({ ...LinkBase, kind: z.literal("url") }),
]);
export type TaskLink = z.infer<typeof TaskLink>;

export const AttentionReason = z.object({
  kind: z.enum([
    "blocked_step",
    "pr_checks_failing",
    "pr_changes_requested",
    "pr_conflict",
    "session_needs_input",
    "session_failed",
    "review_stalled",
    "review_stuck",
    "review_failed",
    "review_unattended",
    "import_failed",
    "sail",
    "agent_request",
    "machine_disconnected",
    "choose_machine",
  ]),
  severity: z.enum(["warning", "error"]),
  message: z.string(),
  /** What raised the flag (`link:<id>`, `pr:<id>:checks`, `steps`, ...): the same while the same thing is wrong. */
  key: z.string(),
  /**
   * The state that raised it (a thread's status and last activity, a PR's head commit, the blocked steps). A
   * dismissal hides the reason only while this is unchanged, so a new failure brings the flag back.
   */
  fingerprint: z.string(),
});
export type AttentionReason = z.infer<typeof AttentionReason>;

/** A reason the user dismissed, hidden while the state that raised it stands; restoring it shows it again. */
export const DismissedAttention = AttentionReason.extend({ dismissedAt: IsoDate, dismissedBy: z.string() });
export type DismissedAttention = z.infer<typeof DismissedAttention>;

/** Which flag to dismiss or restore, by its reason's key; absent for every flag on the task. */
export const AttentionDismissalInput = z.object({ key: z.string().min(1).optional() });
export type AttentionDismissalInput = z.infer<typeof AttentionDismissalInput>;

/** A stored dismissal: `key` and `fingerprint` are the dismissed reason's (see AttentionReason). */
export interface AttentionDismissal {
  key: string;
  fingerprint: string;
  actor: string;
  dismissedAt: string;
}

/** An agent's standing request for the user to look at a task (the request_attention tool). */
export const AttentionRequest = z.object({
  /** What the user should look at. */
  message: z.string(),
  /** Who asked: the agent's label. */
  actor: z.string(),
  requestedAt: IsoDate,
});
export type AttentionRequest = z.infer<typeof AttentionRequest>;

export const CurrentStep = z.object({
  id: z.string(),
  title: z.string(),
  phaseTitle: z.string(),
  status: StepStatus,
  /** 1-based "phase.step" label, e.g. "2.3". */
  index: z.string(),
});
export type CurrentStep = z.infer<typeof CurrentStep>;

export const LogbookEntry = z.object({
  id: z.number().int(),
  taskId: z.string(),
  at: IsoDate,
  actor: z.string(),
  type: z.string(),
  payload: z.record(z.string(), z.unknown()),
});
export type LogbookEntry = z.infer<typeof LogbookEntry>;

export const ImportStatus = z.enum(["pending", "failed", "done"]);
export type ImportStatus = z.infer<typeof ImportStatus>;

/** A task created from a ticket or a GitHub issue: the title, description and labels are filled in by a background job. */
export const TaskImport = z.object({
  status: ImportStatus,
  /** Why the last attempt failed; null unless the status is "failed". */
  error: z.string().nullable(),
  /** The ticket key or URL, or the issue URL, the task was created from. */
  sourceUrl: z.string(),
  /** When the import last changed (its last attempt), so a dismissed failure returns when a retry fails again. */
  updatedAt: IsoDate.optional(),
  /** While it is pending: the machine whose agent reads it, once it was sent to one. */
  machine: z.string().nullable().optional(),
  /** While it is pending: why it waits, when no machine can run it now. */
  waiting: z.string().nullable().optional(),
});
export type TaskImport = z.infer<typeof TaskImport>;

/** Compact pointer to another task, e.g. the one that resolved this one. */
export const TaskRef = z.object({
  id: z.string(),
  number: z.number().int(),
  /** The machine prefix of a task made on a machine while the board couldn't be reached (`#E7`); absent or empty otherwise. */
  numberPrefix: z.string().optional(),
  title: z.string(),
});
export type TaskRef = z.infer<typeof TaskRef>;

/** An epic's children counted by status. Archived children don't count; closed ones count as done. */
export const EpicRollup = z.object({
  total: z.number().int(),
  done: z.number().int(),
  byStatus: z.record(TaskStatus, z.number().int()),
});
export type EpicRollup = z.infer<typeof EpicRollup>;

/** The other end of a blocks / blocked-by relation: enough to show it, and to tell whether it still blocks. */
export const TaskRelation = TaskRef.extend({
  status: TaskStatus,
  /** An archived task that isn't Done still blocks, but its card isn't on the board. */
  archived: z.boolean(),
});
export type TaskRelation = z.infer<typeof TaskRelation>;

/** A calendar date, `YYYY-MM-DD`, that exists (so not 2026-02-30). */
export const DueDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "A due date is YYYY-MM-DD")
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
  }, "Not a real date");

/** Where a task moved to on another machine (backup.md#moving-tasks-between-machines), on the copy it left here. */
export const MovedTo = z.object({
  machine: z.string(),
  number: z.number().int(),
  at: IsoDate,
});
export type MovedTo = z.infer<typeof MovedTo>;

/** A task that came from another board and took a new number here: "was #12 on Main" (ADRs 0040, 0059). */
export const MovedFrom = z.object({
  board: z.string(),
  number: z.number().int(),
  numberPrefix: z.string(),
  at: z.string(),
  /**
   * The number was this same board's, before a migration into Cortex gave a machine's number (`#E7`) a board number:
   * a reference to it still finds the task here.
   */
  sameBoard: z.boolean().optional(),
  /** It came without its project. */
  alone: z.boolean().optional(),
});
export type MovedFrom = z.infer<typeof MovedFrom>;

/** The machine holding a task (fleet.md#held-tasks), on the task's summary. */
export const TaskHold = z.object({
  machineId: z.string(),
  machineName: z.string(),
  since: IsoDate,
  /** Since when the board counts the machine as disconnected (nothing heard for five minutes); null while it doesn't. */
  disconnectedAt: IsoDate.nullable().optional(),
});
export type TaskHold = z.infer<typeof TaskHold>;

/**
 * A task that moved from a machine that may still start it (fleet.md#the-start-lease): no start of it elsewhere is let go
 * ahead until that machine answers, or `until`, when the last leave it was given runs out.
 */
export const TaskMoving = z.object({
  fromName: z.string(),
  until: IsoDate,
});
export type TaskMoving = z.infer<typeof TaskMoving>;

/**
 * The last machine that held a task, kept once it is back (fleet.md#where-a-task-ran): the card keeps its
 * letter as history. `machineId` is null when the machine isn't this board's (a restore from another board).
 */
export const TaskRanOn = z.object({
  machineId: z.string().nullable(),
  machineName: z.string(),
  prefix: z.string(),
});
export type TaskRanOn = z.infer<typeof TaskRanOn>;

/**
 * The branch a task's work goes on since it was reassigned to another machine (fleet.md#handover-branches): made fresh
 * from what was pushed of the branch before it, which nothing on the task writes to again.
 */
export const WorkingBranch = z.object({
  /** Null when origin had none of the branches before it: the next agent makes one from the task's usual base. */
  name: z.string().min(1).nullable(),
  /** The branch it was forked from, and the commit it started at; null with `name`. */
  from: z.string().min(1).nullable(),
  base: z.string().min(1).nullable(),
  /** Every branch the task's work was on before, oldest first: kept on origin as a record. */
  retired: z.array(z.string()),
});
export type WorkingBranch = z.infer<typeof WorkingBranch>;

/**
 * The machine a cloud board picked for a task on Any machine (ADR 0039). `machineId` is null once its hand-over failed
 * or the task left it: the next start picks again.
 */
export const TaskMachinePick = z.object({
  machineId: z.string().nullable(),
  machineName: z.string(),
  /** Why that machine, in a sentence with no full stop. */
  reason: z.string(),
  at: IsoDate,
});
export type TaskMachinePick = z.infer<typeof TaskMachinePick>;

export const TaskSummary = z.object({
  id: z.string(),
  number: z.number().int(),
  /** The machine prefix of a task made on a machine while the board couldn't be reached (`#E7`); absent or empty otherwise. */
  numberPrefix: z.string().optional(),
  /** The connected machine that holds the task and orders its changes; null for a task the board holds itself. */
  hold: TaskHold.nullable().optional(),
  /** Moved from a machine that may still start it, until it answers or its leave runs out; null or absent otherwise. */
  moving: TaskMoving.nullable().optional(),
  /**
   * Where the task is to run: a connected machine's id, `here`, `any` (Any machine, a cloud board's) or a list of machines;
   * null follows its epic's, then its project's default (runOn.ts). On a cloud board's epic, the choice for its tasks.
   */
  runOn: z.string().nullable().optional(),
  /** A cloud board's task in an epic: the epic's `runOn`, which the task follows when it has none of its own. */
  epicRunOn: z.string().nullable().optional(),
  /** A cloud board's task on Any machine that was picked for (ADR 0039); absent before. */
  machinePick: TaskMachinePick.optional(),
  /** The last machine that held the task, also once it is back; null or absent for one that never ran on a machine. */
  ranOn: TaskRanOn.nullable().optional(),
  projectId: z.string(),
  kind: TaskKind,
  /** The epic this task belongs to; null for loose tasks and for epics. */
  parent: TaskRef.nullable(),
  /** Children counted by status; null unless this is an epic. */
  rollup: EpicRollup.nullable(),
  title: z.string(),
  status: TaskStatus,
  position: z.string(),
  archivedAt: IsoDate.nullable(),
  createdBy: z.string(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
  statusChangedAt: IsoDate,
  /** Normalised labels (see normalizeLabel), sorted by name. */
  labels: z.array(z.string()),
  /** Tasks that must be Done before this one is ready, by number. */
  blockedBy: z.array(TaskRelation),
  /** Tasks waiting on this one, by number. */
  blocks: z.array(TaskRelation),
  /** True while any of `blockedBy` isn't Done (see isBlocked). */
  blocked: z.boolean(),
  resolution: TaskResolution.nullable(),
  /** The task that delivered or duplicates this one; null for "won't do" or once that task is deleted. */
  resolvedBy: TaskRef.nullable(),
  progress: z.object({ done: z.number().int(), total: z.number().int() }),
  /** Per-step statuses in plan order, for segmented progress bars. */
  stepStatuses: z.array(StepStatus),
  currentStep: CurrentStep.nullable(),
  /** How many screenshots its plan steps carry (planScreenshots). Optional: a copy from before it existed has none. */
  screenshots: z.number().int().optional(),
  links: z.array(TaskLink),
  /** What needs the user now. Reasons they dismissed are left out and listed in `dismissedAttention`. */
  attention: z.array(AttentionReason),
  /** Reasons the user dismissed that would otherwise still show, so they can be restored. */
  dismissedAttention: z.array(DismissedAttention),
  /** The agent's request behind an `agent_request` attention reason; null when no agent has one standing. */
  attentionRequest: AttentionRequest.nullable(),
  lastNote: z.object({ text: z.string(), actor: z.string(), at: IsoDate }).nullable(),
  /** Per-task auto-review override; null inherits the global setting. */
  autoReview: z.boolean().nullable(),
  /** Per-task reviewer model override; null inherits the project's, then the board's. */
  reviewModel: ModelChoice.nullable(),
  /**
   * How many of Review PRs' reviewers this task's PRs get, or exactly which models (resolvePrReviewers); null follows
   * the automation. Optional: a copy from before it existed has none.
   */
  prReviewers: TaskPrReviewers.nullable().optional(),
  /**
   * The task's own model for the operations Sail runs on it (Start planned tasks, Fix PRs, custom automations),
   * above the automation's and the board's; one left out follows them. Optional: a copy from before it existed has none.
   */
  operationModels: TaskOperationModels.optional(),
  /** Per-task Sail flag: null is Default, true is On, false is Off. Start planned tasks only starts tasks flagged On. */
  sail: z.boolean().nullable(),
  /**
   * Per-task auto-merge flag: null is Default (off), true is On, false is Off. Only On lets merge_task_pr merge the
   * task's PR into the default branch.
   */
  autoMerge: z.boolean().nullable(),
  /**
   * True when its agent makes a mockup and waits for the user's pick before it builds. Never on with `autoMerge`: read
   * the two with `checkChoice`. Optional: a copy from before it existed has none.
   */
  mockupFirst: z.boolean().optional(),
  /** What the user signed off of what PR reviewers asked a person to settle. Absent when nothing. */
  signOffs: z.array(SignOff).optional(),
  /** True shows the task in the priority lane above every project; always false for an epic. */
  priority: z.boolean(),
  /**
   * A manual task: one for people to track, which agents and Sail leave alone. It needs no plan, never gets a
   * review round or hand-off, and can't be flagged for Sail, auto-merge or a mockup first. Always false for an epic.
   */
  manual: z.boolean(),
  /** Optional due date, `YYYY-MM-DD` with no time or timezone; null for none. */
  dueDate: DueDate.nullable(),
  /** An epic's delivery; null for a task, and for an epic nobody chose one for yet (which delivers to main). */
  delivery: EpicDelivery.nullable(),
  /**
   * The integration branch: an epic's own while it uses integration delivery, and for a task in such an epic the same
   * branch, which the task starts from and opens its pull request against. Null otherwise.
   */
  integrationBranch: z.string().nullable(),
  /** That branch was there already and isn't the board's, which never makes it again or deletes it. */
  integrationBranchAdopted: z.boolean().optional(),
  /** The task's own target branch; null (or absent) follows its epic, then its project. Read it with `taskTarget`. */
  targetBranch: z.string().nullable().optional(),
  /** Its project's default target branch, so that a task alone says where it goes; null (or absent) for none. */
  projectTargetBranch: z.string().nullable().optional(),
  /** Set once the task was reassigned to another machine with work pushed; null or absent otherwise. */
  workingBranch: WorkingBranch.nullable().optional(),
  /** An integration epic's merge into the default branch; null for anything else. */
  integrationMerge: IntegrationMerge.nullable(),
  /** Local review badge; null when the task has never been reviewed. */
  review: TaskReviewSummary.nullable(),
  /** The model tier its planner suggests for implementing it; null when none is set. */
  suggestedModel: SuggestedModel.nullable(),
  /** Set when the task was created from an issue URL; null otherwise. */
  import: TaskImport.nullable(),
  /** Set on the archived copy of a task that was moved to another machine; null otherwise. */
  movedTo: MovedTo.nullable(),
  /** Its number on the board it came from, when it had to take another here; null otherwise. */
  movedFrom: MovedFrom.nullable().optional(),
  /** Where it came from and whether the owner approved it (approvals.ts); absent on a board without the gate. */
  gate: TaskGate.nullable().optional(),
});
export type TaskSummary = z.infer<typeof TaskSummary>;

/**
 * Why Sail isn't merging a task's PR. `reason` reads after a colon ("Not merging yet: its checks are
 * pending"); `setting` is the switch that stops it, when one does. `orElse` is set when Sail won't merge it as it is, and
 * says what would help besides the user merging it by hand ("change its base"): agents never merge by hand, so the web
 * and get_task each word that for their reader.
 */
export const NotMerging = z.object({
  reason: z.string(),
  setting: z.enum(["pause_sail", "merge_ready_prs"]).nullable(),
  orElse: z.string().optional(),
});
export type NotMerging = z.infer<typeof NotMerging>;

/**
 * Why Start planned isn't starting a Planned task the user flagged for it. `reason` reads after a colon ("Not starting
 * yet: its Codex session on bridge is still working"). `about` says what it is about, for which the web and get_task
 * each word what helps, as only one of them speaks to the user:
 *
 * - `sail`: a switch of Sail's, which is `setting`.
 * - `attempt`: Sail tried it once already since it came into Planned; `runId` is that run while it can be retried.
 * - `working`: an agent that is at work on it; the task starts once that is done.
 * - `unsure`: an agent that may be, as far as the board can tell. `linkId` is its link, which the user can take off.
 * - `task`: something of the task or its project (a blocker, no repository).
 * - `machine`: no machine it may run on can take it. `room`: one can, once it has room.
 */
export const NotStarting = z.object({
  reason: z.string(),
  about: z.enum(["sail", "attempt", "working", "unsure", "task", "machine", "room"]),
  setting: z.enum(["pause_sail", "start_planned"]).optional(),
  linkId: z.string().optional(),
  runId: z.string().optional(),
});
export type NotStarting = z.infer<typeof NotStarting>;

export const TaskDetail = TaskSummary.extend({
  description: z.string().nullable(),
  planContext: z.string().nullable(),
  phases: z.array(PlanPhase),
  events: z.array(LogbookEntry),
  /** Tasks closed as done by, or duplicates of, this one. */
  resolves: z.array(TaskRef.extend({ resolution: TaskResolution })),
  /** Local review rounds, oldest first, each with its findings. */
  reviews: z.array(TaskReview),
  /** An epic's children, archived ones included, in board order; empty for a task. */
  children: z.array(TaskSummary),
  /** Tokens and API-equivalent cost of its sessions, threads and board runs; null when none were read. */
  usage: TaskUsage.nullable(),
  /**
   * Set while the task is flagged for auto-merge, has an open PR and Sail isn't merging it; also for one that merges
   * into its epic's branch with no flag, when its PR is of another repository.
   */
  notMerging: NotMerging.optional(),
  /**
   * What PR reviewers asked the user to settle on its open pull requests and they haven't signed off, each with its pull request: nothing
   * merges it without them until they do. Absent when nothing waits.
   */
  awaitsSignOff: z.array(SignOffRequest).optional(),
});
export type TaskDetail = z.infer<typeof TaskDetail>;

export const T3IntegrationStatus = z.object({
  detected: z.boolean(),
  origin: z.string().nullable(),
  environmentId: z.string().nullable(),
  label: z.string().nullable(),
  liveStatus: z.enum(["off", "ok", "error"]),
  error: z.string().nullable(),
});
export type T3IntegrationStatus = z.infer<typeof T3IntegrationStatus>;

export const BoardSnapshot = z.object({
  projects: z.array(Project),
  /** The General project (no folder, for work that belongs to no repo), or null while none exists. */
  generalProjectId: z.string().nullable(),
  tasks: z.array(TaskSummary),
  /** Label colour overrides by label; labels not listed take a hue hashed from their name. */
  labelColors: z.record(z.string(), LabelHue),
  integrations: z.object({ t3: T3IntegrationStatus }),
  sail: SailStatus,
});
export type BoardSnapshot = z.infer<typeof BoardSnapshot>;

export const BoardEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("project.upserted"), project: Project }),
  z.object({ type: z.literal("project.deleted"), projectId: z.string() }),
  z.object({ type: z.literal("task.upserted"), task: TaskSummary }),
  z.object({ type: z.literal("task.deleted"), taskId: z.string() }),
  z.object({ type: z.literal("task.detail_changed"), taskId: z.string() }),
  z.object({ type: z.literal("integrations.changed"), t3: T3IntegrationStatus }),
  /** Label colours are board-wide, so a change is sent whole rather than per task. */
  z.object({ type: z.literal("labels.colors_changed"), labelColors: z.record(z.string(), LabelHue) }),
  /** A run started or finished, or Sail settings or pause changed. Sent whole: it is small and board-wide. */
  z.object({ type: z.literal("sail.changed"), sail: SailStatus }),
  /**
   * Something worth the user's attention happened. `unread` counts every unread notification. The window shows the OS
   * notification and badge from this.
   */
  z.object({
    type: z.literal("notification.created"),
    notification: InboxNotification,
    unread: z.number(),
  }),
  /** Notifications were read or removed (their task was deleted); the inbox refetches. */
  z.object({ type: z.literal("notifications.changed"), unread: z.number() }),
  /** A suggested change was made, accepted, rejected or went stale; Settings refetches. `open` counts the open ones. */
  z.object({ type: z.literal("suggestions.changed"), open: z.number() }),
  /**
   * Providers were added, removed, switched or given a new CLI path, or a check run behind a cached answer found
   * something new. Sent whole: the list is short.
   */
  z.object({ type: z.literal("providers.changed"), providers: ProviderSettings }),
  /** A connected machine's report of its agent CLIs, models or plan limits was read again (machineProviders.ts). */
  z.object({ type: z.literal("machineProviders.changed"), machineId: z.string() }),
  /** One of the board's skills was added, changed or removed, or a machine's choice for one (Settings › Skills). */
  z.object({ type: z.literal("skills.changed") }),
  /** Something shown in Settings changed, here or on another board of the server; clients read the settings again. */
  z.object({ type: z.literal("settings.changed") }),
  /** A cloud board's time zone was set: its times show in it, in every window. */
  z.object({ type: z.literal("time_zone.changed"), timeZone: TimeZone }),
  /** What the machines were asked for as Stats opened is stored, or they didn't answer; an open Stats page reads again. */
  z.object({ type: z.literal("stats.changed") }),
  /** The whole board was replaced (restored from a backup); clients refetch everything. */
  z.object({ type: z.literal("board.reset") }),
  /**
   * A connected machine was added, changed or removed, or its connection changed; Settings refetches the list.
   * `onlyShown` when an automation can't go by what changed, as how far a check of a machine's projects is: Sail doesn't
   * look at the board for it.
   */
  z.object({ type: z.literal("fleet.changed"), onlyShown: z.literal(true).optional() }),
  /** One of the server's boards was made, changed, archived, restored or deleted; sent to every board's pages. */
  z.object({ type: z.literal("boards.changed") }),
  /**
   * A device signed in or out, was renamed, asks to manage Cortex or was answered; sent to every board's pages, which
   * read again what they may do (ADR 0051).
   */
  z.object({ type: z.literal("devices.changed") }),
]);
export type BoardEvent = z.infer<typeof BoardEvent>;

// ── Inputs ───────────────────────────────────────────────────────────────

/** A branch somebody names for work to go into: its spelling is checked on the server (`branchNameProblem`). */
export const TargetBranchName = z.string().trim().min(1).max(MAX_BRANCH_NAME);

/** `GET /api/projects/:id/branches`: the branches of a project's repository, for the picker, as its git host has them now. */
export const ProjectBranches = z.object({
  defaultBranch: z.string().nullable(),
  /** Those whose name has the search in it, the default branch included. */
  branches: z.array(z.string()),
  /** Whether there are more than were read. */
  more: z.boolean(),
});
export type ProjectBranches = z.infer<typeof ProjectBranches>;

export const PlanStepInput = z.object({
  /** Existing step id — when present in set_plan, the step keeps its status/timestamps. */
  id: z.string().optional(),
  title: z.string().trim().min(1),
  notes: z.string().optional(),
  status: StepStatus.optional(),
});
export type PlanStepInput = z.infer<typeof PlanStepInput>;

export const PlanInput = z.object({
  context: z.string().optional(),
  /** Omit to keep the current suggestion; null clears it. */
  suggestedModel: SuggestedModelInput.nullable().optional(),
  phases: z
    .array(
      z.object({
        id: z.string().optional(),
        title: z.string().trim().min(1),
        steps: z.array(PlanStepInput),
      }),
    )
    .min(1),
});
export type PlanInput = z.infer<typeof PlanInput>;

export const CreateProjectInput = z.object({
  title: z.string().trim().min(1).optional(),
  workspaceRoot: z.string().trim().min(1).optional(),
  /** A git remote or `host/owner/repo`, stored as the address. Read from the folder's remote when left out. */
  repository: z.string().trim().min(1).max(500).optional(),
  /** In the cloud, instead of a repository: the machine and folder a project with none is keyed by. */
  onMachine: ProjectOnMachine.optional(),
  icon: ProjectIcon.nullable().optional(),
  t3ProjectId: z.string().optional(),
});
export type CreateProjectInput = z.infer<typeof CreateProjectInput>;

/**
 * `POST /api/projects`: the project, and for one asked for by a folder on a machine, how it came about, as the folder's
 * repository may have a project already (docs/features/cortex.md#adding-a-folder).
 */
export const AddedProject = Project.extend({
  /** `added` just now, `restored` from the archive, or `existing`: the repository's project, already on the board. */
  outcome: z.enum(["added", "restored", "existing"]).optional(),
  /** What the user should know of its folder on that machine: it keeps another one, or this one couldn't be set. */
  note: z.string().nullable().optional(),
});
export type AddedProject = z.infer<typeof AddedProject>;

/** `PATCH /api/projects/:id`: the project, and what the user should know of a folder project's folder once it is keyed. */
export const UpdatedProject = Project.extend({ note: AddedProject.shape.note });
export type UpdatedProject = z.infer<typeof UpdatedProject>;

export const UpdateProjectInput = z.object({
  title: z.string().trim().min(1).optional(),
  workspaceRoot: z.string().trim().min(1).nullable().optional(),
  /** As on create; null forgets it. A new folder without one has it read again. */
  repository: z.string().trim().min(1).max(500).nullable().optional(),
  /**
   * In the cloud: points a project with no repository at a folder, on its machine or another. Giving such a project a
   * `repository` keys it by that instead, and the folder becomes its checkout on that machine when it is one.
   */
  onMachine: ProjectOnMachine.optional(),
  icon: ProjectIcon.nullable().optional(),
  collapsed: z.boolean().optional(),
  archived: z.boolean().optional(),
  reviewSkill: ReviewSkillRef.nullable().optional(),
  /** null (or inherit) inherits the board's reviewer models. */
  reviewModel: ModelChoice.nullable().optional(),
  planSkill: PlanSkillRef.nullable().optional(),
  /**
   * Where the project's tasks run unless a task or its epic says otherwise: a connected machine's id, `any` (Any
   * machine, a cloud board's) or a list of machines (`machineListValue`); null for this machine.
   */
  runOn: RunOn.nullable().optional(),
  /** The default target branch of its tasks, one that exists on its git host; null for the repository's default branch. */
  targetBranch: TargetBranchName.nullable().optional(),
});
export type UpdateProjectInput = z.infer<typeof UpdateProjectInput>;

export const LinkInput = z.object({
  /** URL, ticket key (ABC-123), GitHub PR URL, t3code:// thread link or T3 thread id. Kind is inferred when omitted. */
  value: z.string().trim().min(1).optional(),
  kind: LinkKind.optional(),
  label: z.string().optional(),
  t3Thread: T3ThreadRef.optional(),
  /** A Claude Code, Codex or Copilot CLI session, so the board can resume it in a terminal (and show its status). */
  agentSession: AgentSessionRef.optional(),
});
export type LinkInput = z.infer<typeof LinkInput>;

/** What adding a link returns: the link, plus a warning when it was accepted with something unverified. */
export type AddLinkResult = TaskLink & { warning?: string };

export const CreateTaskInput = z
  .object({
    projectId: z.string(),
    /** Required unless `sourceUrl` is given, which supplies a placeholder title until the import fills it in. */
    title: z.string().trim().min(1).optional(),
    description: z.string().optional(),
    plan: PlanInput.optional(),
    /** "epic" makes an epic, which takes no plan. Defaults to "task". */
    kind: TaskKind.optional(),
    /** The epic to put the task in (uuid, "#42" or "42"); it must be in the same project. */
    epicId: z.string().trim().min(1).optional(),
    links: z.array(LinkInput).optional(),
    /** Normalised by the server; see normalizeLabels. */
    labels: z.array(z.string()).optional(),
    /** The Sail flag: null or omitted is Default. */
    sail: z.boolean().nullable().optional(),
    /** The auto-merge flag: null or omitted is Default (off). */
    autoMerge: z.boolean().nullable().optional(),
    /** True makes its agent show a mockup first; not with `autoMerge: true`. Defaults to false. */
    mockupFirst: z.boolean().optional(),
    /** True puts the task in the priority lane. Defaults to false. */
    priority: z.boolean().optional(),
    /** The branch the task starts from and goes into, which exists already; null or omitted follows its epic, then its project. */
    targetBranch: TargetBranchName.nullable().optional(),
    /** True makes a manual task, which needs no plan and which agents and Sail leave alone. Defaults to false. */
    manual: z.boolean().optional(),
    /** Tasks that block this one (uuid, "#42" or "42"). */
    blockedBy: z.array(z.string().trim().min(1)).optional(),
    /**
     * A ticket key or URL, or a GitHub issue or milestone URL. The task is created at once with the issue as its title
     * and link, and a background job fills in the title, description and labels (a milestone becomes an epic of its
     * open issues). Can't be combined with a plan.
     */
    sourceUrl: z.string().trim().min(1).optional(),
    /** Where the task lands. Defaults to "planned" when a plan is given and to "backlog" otherwise. */
    status: z.enum(["backlog", "planned"]).optional(),
    /** What it was made from, when others wrote that: kept with its origin, and it then always needs approval. */
    cameFrom: CameFrom.optional(),
    actor: z.string().optional(),
  })
  .refine((input) => input.title !== undefined || input.sourceUrl !== undefined, {
    message: "Provide a title or a sourceUrl",
    path: ["title"],
  })
  .refine((input) => input.sourceUrl === undefined || input.plan === undefined, {
    message: "A task imported from an issue can't be created with a plan",
    path: ["plan"],
  });

export type CreateTaskInput = z.infer<typeof CreateTaskInput>;

export const UpdateTaskInput = z.object({
  title: z.string().trim().min(1).optional(),
  description: z.string().nullable().optional(),
  planContext: z.string().nullable().optional(),
  projectId: z.string().optional(),
  archived: z.boolean().optional(),
  /** null inherits the global auto-review setting. */
  autoReview: z.boolean().nullable().optional(),
  /** null (or inherit) inherits the project's reviewer model, then the board's. */
  reviewModel: ModelChoice.nullable().optional(),
  /** null follows Review PRs' own reviewers. */
  prReviewers: TaskPrReviewers.nullable().optional(),
  /** Sets the task's model for each operation named; null (or inherit) for one clears it, null for all clears them. */
  operationModels: TaskOperationModelsInput.nullable().optional(),
  /** null is Default: Start planned tasks never starts the task. */
  sail: z.boolean().nullable().optional(),
  /** null is Default: merge_task_pr refuses to merge the task's PR, as for false. True turns `mockupFirst` off. */
  autoMerge: z.boolean().nullable().optional(),
  /** True makes its agent show a mockup first, and turns `autoMerge` off. */
  mockupFirst: z.boolean().optional(),
  /** True puts the task in the priority lane above every project; false takes it out. */
  priority: z.boolean().optional(),
  /** As on create; null follows its epic, then its project. Only the user changes it once the task has started. */
  targetBranch: TargetBranchName.nullable().optional(),
  /** True makes it a manual task, clearing its Sail, auto-merge and mockup flags; false makes it a code task again. */
  manual: z.boolean().optional(),
  /** null clears it. */
  dueDate: DueDate.nullable().optional(),
  /** Replaces the whole label list. */
  labels: z.array(z.string()).optional(),
  /** null clears it. */
  suggestedModel: SuggestedModelInput.nullable().optional(),
  /** The epic to put the task in (uuid, "#42" or "42"); null takes it out of its epic. */
  epicId: z.string().trim().min(1).nullable().optional(),
  /** Tasks to add as blockers of this one (uuid, "#42" or "42"). A cycle is rejected. */
  addBlockedBy: z.array(z.string().trim().min(1)).optional(),
  /** Blockers to remove. Removing a relation that doesn't exist does nothing. */
  removeBlockedBy: z.array(z.string().trim().min(1)).optional(),
  /**
   * With `sail: true` from the owner, signed in: the `TaskGate.version` they saw, which turning Sail on approves (ADR
   * 0046). One the task has changed from since leaves it waiting; the flag is set all the same.
   */
  approving: ApprovingVersion.optional(),
});
export type UpdateTaskInput = z.infer<typeof UpdateTaskInput>;

export const SetDeliveryInput = z.object({
  delivery: EpicDelivery,
  /**
   * With `integration`: a branch that exists already, used as it is; null for one the board makes,
   * `epic/<number>-<title>`. Left out keeps the branch the epic has, or makes one.
   */
  branch: TargetBranchName.nullable().optional(),
});
export type SetDeliveryInput = z.infer<typeof SetDeliveryInput>;

export const MoveTaskInput = z.object({
  status: TaskStatusInput.optional(),
  /** Place before this task (same project+status). */
  beforeId: z.string().nullable().optional(),
  /** Place after this task (same project+status). */
  afterId: z.string().nullable().optional(),
  /** With a move to Planned from the owner, signed in: the version they saw, which the move approves, as `UpdateTaskInput`'s. */
  approving: ApprovingVersion.optional(),
});
export type MoveTaskInput = z.infer<typeof MoveTaskInput>;

/** Project ids the sidebar leaves out of its list (board-layout.md#which-projects-are-listed). */
const UnlistedProjects = z.array(z.string().min(1).max(100)).max(1000);

/** Days a deleted task stays restorable (task-lifecycle.md#deleting). */
export const TrashRetentionDays = z.number().int().min(1).max(365);
export const DEFAULT_TRASH_RETENTION_DAYS = 30;

export const DeleteTaskInput = z.object({
  /** For an epic: delete its tasks with it (restored together), instead of leaving them as loose tasks. */
  withTasks: z.boolean().optional(),
});
export type DeleteTaskInput = z.infer<typeof DeleteTaskInput>;

/**
 * Several tasks (references: uuid, "#42" or "42") for one trash action in one write: a bulk delete (one confirm, one
 * Undo), a restore, or a purge.
 */
export const TaskRefsInput = z.object({ tasks: z.array(z.string().trim().min(1)).min(1).max(500) });
export type TaskRefsInput = z.infer<typeof TaskRefsInput>;

/** What a delete put in the trash: the ids to pass back to restore for Undo. */
export const DeleteTasksResult = z.object({
  deleted: z.array(z.string()),
});
export type DeleteTasksResult = z.infer<typeof DeleteTasksResult>;

/** A task in the trash, for Settings → Tasks → Recently deleted. */
export const TrashedTask = z.object({
  id: z.string(),
  number: z.number().int(),
  numberPrefix: z.string().optional(),
  title: z.string(),
  kind: TaskKind,
  projectId: z.string(),
  status: TaskStatus,
  deletedAt: IsoDate,
  /** When the purge removes it for good. */
  purgeAt: IsoDate,
  /** The epic it was deleted together with, when it was; restoring that epic brings it back too. */
  withEpic: z.number().int().nullable(),
});
export type TrashedTask = z.infer<typeof TrashedTask>;

export const CloseTaskInput = z
  .object({
    resolution: TaskResolution,
    /** The delivering / original task: uuid, "#42" or "42". Required unless the resolution is wont_do. */
    byTask: z.string().trim().min(1).optional(),
  })
  .refine((input) => resolutionNeedsTask(input.resolution) === (input.byTask !== undefined), {
    message: "completed and duplicate need byTask; wont_do must not have one",
    path: ["byTask"],
  });
export type CloseTaskInput = z.infer<typeof CloseTaskInput>;

export const StepPatch = z.object({
  title: z.string().trim().min(1).optional(),
  notes: z.string().nullable().optional(),
  /** When set, appended to existing notes on a new paragraph instead of replacing. */
  appendNotes: z.string().optional(),
  status: StepStatus.optional(),
});
export type StepPatch = z.infer<typeof StepPatch>;

/** What the board's hand-off menus can start: a T3 Code thread, or a session of a CLI harness (LAUNCHABLE_HARNESSES). */
export const HandoffTarget = z.enum(["t3-code", "claude-code", "codex", "copilot-cli", "antigravity"]);
export type HandoffTarget = z.infer<typeof HandoffTarget>;

/** Every target shown, as a target added later starts. */
export const DEFAULT_HANDOFF_MENUS = Object.fromEntries(
  HandoffTarget.options.map((target) => [target, true]),
) as Record<HandoffTarget, boolean>;

/** Most custom hand-offs the settings hold. */
export const CUSTOM_HANDOFFS_MAX = 20;
export const CUSTOM_HANDOFF_NAME_MAX = 60;
export const CUSTOM_HANDOFF_PROMPT_MAX = 20_000;

/**
 * Where a custom hand-off runs: a new worktree, the task's own worktree (a new one when the task has none yet), or the
 * project's checkout.
 */
export const CustomHandoffWorkspace = z.enum(["new_worktree", "task_worktree", "current"]);
export type CustomHandoffWorkspace = z.infer<typeof CustomHandoffWorkspace>;

/**
 * A saved prompt in the tasks' hand-off menus (Settings → Custom hand-offs): what it starts, where, on which
 * model, and whether it starts at once or opens the launch dialog filled in. See docs/features/agent-handoff.md.
 */
export const CustomHandoff = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "letters, digits, - and _ only"),
  /** Its name in the menu. */
  name: z.string().trim().min(1).max(CUSTOM_HANDOFF_NAME_MAX),
  /** The first message, with `{{task}}`-style placeholders (customHandoffs.ts). Blank sends the task's reference alone. */
  prompt: z.string().max(CUSTOM_HANDOFF_PROMPT_MAX),
  target: HandoffTarget,
  /** Start at once on the saved choices instead of opening the launch dialog. */
  skipDialog: z.boolean(),
  /** `inherit` runs on the model a plain launch of the task would (the board's Launch setting, else the task's own). */
  model: ModelChoice,
  workspace: CustomHandoffWorkspace,
  /**
   * Whether its session writes the task's code (ADR 0020); absent follows the workspace (customHandoffWritesCode): a
   * worktree yes, the project's checkout no.
   */
  writesCode: z.boolean().optional(),
  /** The projects whose tasks offer it; null offers it everywhere. */
  projectIds: z.array(z.string().min(1)).max(200).nullable(),
});
export type CustomHandoff = z.infer<typeof CustomHandoff>;

export const CustomHandoffs = z
  .array(CustomHandoff)
  .max(CUSTOM_HANDOFFS_MAX)
  .refine((list) => new Set(list.map((h) => h.id)).size === list.length, "Two hand-offs have the same id");
export type CustomHandoffs = z.infer<typeof CustomHandoffs>;

export const AppSettings = z.object({
  /** The issue trackers links and imports know, in the order keys are matched against them. */
  ticketSystems: z.array(TicketSystem),
  githubPolling: z.boolean(),
  /** Which T3 link the primary "Open in T3 Code" action uses. */
  t3LinkTarget: z.enum(["desktop", "browser"]),
  /** Whether a T3 orchestration:read token is stored (the token itself is never returned). */
  t3TokenSet: z.boolean(),
  /**
   * Let agents start T3 threads or CLI sessions (start_task_thread) and message threads (message_task_thread) over MCP. Off by
   * default: unlike the launch dialog, nobody sees the model or access before the agent starts.
   */
  agentT3Threads: z.boolean(),
  /** Moving a task to Review opens a local review round, unless the task overrides it. */
  autoReview: z.boolean(),
  /** The skill reviewers follow, unless the task's project overrides it. */
  reviewSkill: ReviewSkillRef,
  /** The skill bulk-planning sessions follow, unless the project overrides it. */
  planSkill: PlanSkillRef,
  reviewMaxRounds: z.number().int().min(1).max(10),
  /** Let the board run a headless reviewer when no agent picks a round up. */
  headlessReviewEnabled: z.boolean(),
  /**
   * The providers the user added (Settings → Providers), each with its switch and CLI path. One that isn't here is
   * offered nowhere but the Add provider dialog.
   */
  providers: ProviderSettings,
  /**
   * Whether the hand-off menus offer each target when it can start here; false hides it. Existing sessions still
   * reopen, and agents can still start threads (agentT3Threads).
   */
  handoffMenus: z.record(HandoffTarget, z.boolean()),
  /** The user's saved prompts for the hand-off menus, in the order the menus list them. */
  customHandoffs: CustomHandoffs,
  /** Fill in tasks created from a ticket or a GitHub issue URL in the background. */
  issueImportEnabled: z.boolean(),
  /**
   * The model each operation runs on (operations.ts); one left out takes its default, a tier or the task's own.
   * Replaced reviewModel and issueImportModel in 041_operation_models.
   */
  operationModels: OperationModels,
  /** What each suggested model tier means: a description for prompts and an optional T3 Code model. */
  modelTiers: ModelTiers,
  /** Named models beyond the tiers, in the user's order; a task label can pick one (modelProfiles.ts). */
  modelProfiles: ModelProfiles,
  /** Where "Open in terminal" resumes agent sessions. */
  terminal: TerminalSetting,
  /** Windows Terminal only: a tab in its last window, or a new window. */
  terminalOpenIn: TerminalOpenIn,
  /** Which notifications are recorded. */
  notifications: NotificationSettings,
  /** Named sets of board filters, in the order the user keeps them. */
  savedViews: SavedViews,
  /** The projects the sidebar leaves out of its list, by id. Kept as the ones left out, so a new project is listed. */
  unlistedProjects: UnlistedProjects,
  /** The shortcuts the user changed; every other command keeps its default. */
  keybindings: KeybindingOverrides,
  /** The agents' social network (docs/features/social.md). Off by default; its tools only exist while it is on. */
  socialNetwork: z.boolean(),
  /** Days a deleted task stays in the trash, restorable, before the purge removes it for good. */
  trashRetentionDays: TrashRetentionDays,
  /** Cortex asks GitHub at least once a day whether a newer version is out (docs/features/cortex.md#new-versions). */
  checkForUpdates: z.boolean(),
  /** What the user said to the setup guide: their path, and what not to remind them of. */
  setupGuide: SetupGuide,
  /**
   * The zone Cortex's clock runs in. Null until a browser fills it in, when the server goes by its host's clock.
   */
  timeZone: TimeZone.nullable(),
  /** What this computer is called: the name set in Settings, else one made from the host name. */
  machineName: z.string(),
  /** Whether machineName is the host name's default (nothing set). */
  machineNameIsDefault: z.boolean(),
});

export type AppSettings = z.infer<typeof AppSettings>;

export const UpdateSettingsInput = z.object({
  /** Replaces the whole list. */
  ticketSystems: TicketSystems.optional(),
  githubPolling: z.boolean().optional(),
  t3LinkTarget: z.enum(["desktop", "browser"]).optional(),
  agentT3Threads: z.boolean().optional(),
  autoReview: z.boolean().optional(),
  reviewSkill: ReviewSkillRef.optional(),
  planSkill: PlanSkillRef.optional(),
  reviewMaxRounds: z.number().int().min(1).max(10).optional(),
  headlessReviewEnabled: z.boolean().optional(),
  /** Replaces the whole list of added providers. */
  providers: ProviderSettings.optional(),
  /** Merges into the switches: targets left out keep theirs. */
  handoffMenus: z.partialRecord(HandoffTarget, z.boolean()).optional(),
  /** Replaces the whole list of custom hand-offs. */
  customHandoffs: CustomHandoffs.optional(),
  issueImportEnabled: z.boolean().optional(),
  /** Merges into the operations' models: one left out keeps its model, and null puts one back to its default. */
  operationModels: z.partialRecord(BoardOperationId, ModelChoice.nullable()).optional(),
  /** Replaces the tiers given; tiers left out keep their setting. */
  modelTiers: ModelTiers.partial().optional(),
  /** Replaces the whole list of custom models. */
  modelProfiles: ModelProfiles.optional(),
  terminal: TerminalSetting.optional(),
  terminalOpenIn: TerminalOpenIn.optional(),
  /** Merges into the notification settings: kinds left out keep their switch. */
  notifications: UpdateNotificationSettingsInput.optional(),
  /** Replaces the whole list of saved views. */
  savedViews: SavedViews.optional(),
  /** Replaces the whole list. */
  unlistedProjects: UnlistedProjects.optional(),
  /** Replaces the overrides: a command left out goes back to its default. */
  keybindings: KeybindingOverrides.optional(),
  socialNetwork: z.boolean().optional(),
  trashRetentionDays: TrashRetentionDays.optional(),
  checkForUpdates: z.boolean().optional(),
  /** Merges: what is left out stays, and so does each `quiet` left out. */
  setupGuide: SetupGuide.partial().optional(),
  /** A cloud server's only. */
  timeZone: TimeZone.optional(),
  /** null goes back to the host name. */
  machineName: MachineName.nullable().optional(),
  /** null clears the token. */
  t3Token: z.string().trim().nullable().optional(),
});
export type UpdateSettingsInput = z.infer<typeof UpdateSettingsInput>;

/** Whether `POST /api/settings/time-zone` set the zone, or left the one that was there. */
export const FillTimeZoneResult = z.object({ filled: z.boolean(), settings: AppSettings });
export type FillTimeZoneResult = z.infer<typeof FillTimeZoneResult>;

/** A T3 pairing link or code (exchanged for a token by the server) or a raw bearer token. */
export const ConnectT3Input = z.object({ value: z.string().trim().min(1) });
export type ConnectT3Input = z.infer<typeof ConnectT3Input>;

export const IntegrationsStatus = z.object({ t3: T3IntegrationStatus, gitHosts: z.array(GitHostStatus) });
export type IntegrationsStatus = z.infer<typeof IntegrationsStatus>;

/**
 * What a T3 token allows: `operate` starts threads, `read-only` only reads them. Known only when it came from a
 * pairing link, which says what it granted; null for a token pasted as it is.
 */
export const T3Access = z.enum(["operate", "read-only"]).nullable();
export type T3Access = z.infer<typeof T3Access>;

export const ConnectT3Result = z.object({
  settings: AppSettings,
  t3: T3IntegrationStatus,
  warning: z.string().optional(),
});
export type ConnectT3Result = z.infer<typeof ConnectT3Result>;

export const T3ProjectCandidate = z.object({
  t3ProjectId: z.string(),
  title: z.string(),
  workspaceRoot: z.string(),
  icon: ProjectIcon.nullable(),
  /** Already present on the board (matched by workspace key). */
  existingProjectId: z.string().nullable(),
});
export type T3ProjectCandidate = z.infer<typeof T3ProjectCandidate>;

export const FsBrowseResult = z.object({
  path: z.string(),
  parentPath: z.string().nullable(),
  entries: z.array(
    z.object({
      name: z.string(),
      fullPath: z.string(),
      /**
       * The folder is in a git repository, or the top of one; where it isn't, Sail works in the folder itself. Left out,
       * as `repository` is, by a machine from before they were read.
       */
      git: z.boolean().optional(),
      /** What its `origin` names (`github.com/owner/repo`), for the top of a main checkout; null for any other. */
      repository: z.string().nullable().optional(),
    }),
  ),
  /**
   * The address of the repository the folder is a checkout of (`github.com/owner/repo`), by its `origin`: only for the
   * top of a main checkout. Null for any other folder; left out by a machine from before it was read.
   */
  repository: z.string().nullable().optional(),
  /** The folder itself is in a git repository; left out by a machine from before it was read. */
  git: z.boolean().optional(),
});
export type FsBrowseResult = z.infer<typeof FsBrowseResult>;

/**
 * `NEEDS_RUNNER`: what was asked needs the user's own computer, and this server is in the cloud (ADR 0025).
 * `NEEDS_APPROVAL`: the owner hasn't approved the task, or only the owner may do this (ADR 0030).
 */
export const ApiErrorCode = z.enum([
  "NOT_FOUND",
  "PLAN_REQUIRED",
  "VALIDATION",
  "CONFLICT",
  "NEEDS_RUNNER",
  "NEEDS_APPROVAL",
  "INTERNAL",
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCode>;

export const ApiErrorBody = z.object({
  error: z.object({ code: ApiErrorCode, message: z.string(), details: z.unknown().optional() }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

/**
 * What a server is for. `cortex` serves the board and its web app, on this computer or in the cloud
 * (docs/features/cortex.md); `runner` is the headless server on a machine that runs its tasks (docs/features/fleet.md)
 * and serves no web app.
 */
export const ServerRole = z.enum(["runner", "cortex"]);
export type ServerRole = z.infer<typeof ServerRole>;

/** A role as another server may answer it: `board` is an old board server, which this version only reads from. */
export const AnyServerRole = z.enum(["board", ...ServerRole.options]);
export type AnyServerRole = z.infer<typeof AnyServerRole>;

/**
 * `GET /api/health`. `id` lets a client (the desktop shell) tell our server apart from whatever else holds the port;
 * `role` what it is. A `board` is an old board server, from before Cortex served every board; servers from before
 * runners didn't send a role, and were all boards.
 */
export const Health = z.object({
  ok: z.literal(true),
  id: z.string(),
  version: z.string(),
  role: AnyServerRole.default("board"),
});
export type Health = z.infer<typeof Health>;

/**
 * What the image's entry point answers there while Cortex is being updated, when no server can (ADR 0060). `ok` keeps every
 * version's `Health` from taking it for a server.
 */
export const UpdatingHealth = z.object({ ok: z.literal(false), id: z.string(), updating: z.literal(true) });
export type UpdatingHealth = z.infer<typeof UpdatingHealth>;
