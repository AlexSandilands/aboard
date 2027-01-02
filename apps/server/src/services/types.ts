import type { UsageService } from "./usage.ts";
import type { RepoPrReviewsService } from "./repoPrReviews.ts";
import type { TaskSessionsService } from "./taskSessions.ts";
import type {
  DescriptionHit,
  FillTimeZoneResult,
  T3Access,
  AgentSessionSnapshot,
  AppSettings,
  BoardSnapshot,
  CreateProjectInput,
  CreateTaskInput,
  EpicDelivery,
  OperationResolution,
  IssueSnapshot,
  LinkInput,
  LinkMachine,
  MoveTaskInput,
  PlanInput,
  PlanPhase,
  PlanStep,
  PlanStepInput,
  Project,
  ProjectOnMachine,
  ChecklistSource,
  LastVerifyRun,
  ProjectCheckFields,
  SetProjectChecklistInput,
  PrChanges,
  PrSnapshot,
  ResolveFindingInput,
  ReviewFinding,
  ReviewRoundStatus,
  ReviewBriefSkill,
  ReviewSkillRef,
  ReviewTrigger,
  StepPatch,
  StepStatus,
  SubmitReviewInput,
  T3ThreadSnapshot,
  TaskDetail,
  LabelUsage,
  LogbookEntry,
  TrashedTask,
  TaskLink,
  TaskResolution,
  TaskReview,
  TaskStatus,
  TaskSummary,
  TicketRef,
  UpdateProjectInput,
  UpdateSettingsInput,
  UpdateTaskInput,
  TaskRef,
  SignOffRequest,
} from "@repo/contracts";
import type { ImportRecord } from "../db/repos/imports.ts";
import type { ReviewRecord } from "../db/repos/reviews.ts";
import type { ApprovalsService } from "./approvals.ts";
import type { AttachmentsService } from "./attachments.ts";
import type { SailService } from "./sail.ts";
import type { ImageCopiesService } from "./imageCopies.ts";
import type { BoardAccessService } from "./access/boardAccess.ts";
import type { GithubBotsService } from "./access/githubBots.ts";
import type { SecretsService } from "./access/secrets.ts";
import type { BackupService } from "./backup/index.ts";
import type { CustomAutomationsService } from "./customAutomations.ts";
import type { AutomationRequestsService } from "./automationRequests.ts";
import type { RecurringService } from "./recurring.ts";
import type { SharedService } from "./shared.ts";
import type { LogbookService } from "./logbook.ts";
import type { StatsService } from "./stats.ts";
import type { ActivityService } from "./activity.ts";
import type { ProjectFoldersService } from "./machines/projectFolders.ts";
import type { Effects } from "./core.ts";
import type { AttentionService } from "./attention.ts";
import type { ConnectorAccess } from "./access/connectorAccess.ts";
import type { DevicesService } from "./access/devices.ts";
import type { PasskeysService } from "./access/passkeys.ts";
import type { JoinCodesService } from "./machines/joinCodes.ts";
import type { WorkPlacesService } from "./machines/workPlaces.ts";
import type { MachineTrustService } from "./machines/machineTrust.ts";
import type { FleetService } from "./machines/fleet.ts";
import type { MergeClaims } from "./mergeClaims.ts";
import type { HoldsService } from "./machines/holds.ts";
import type { DisconnectsService } from "./machines/disconnects.ts";
import type { MachinePicksService } from "./machines/machinePicks.ts";
import type { ReplacementsService } from "./machines/replacements.ts";
import type { WorkingCopiesService } from "./machines/workingCopies.ts";
import type { RunnerSailService } from "./machines/runnerSail.ts";
import type { NotificationsService } from "./notifications.ts";
import type { SkillSyncService } from "./skillSync.ts";
import type { SkillsService } from "./skills.ts";
import type { SocialService } from "./social.ts";
import type { SuggestionsService } from "./suggestions.ts";

/**
 * The service layer. REST routes, MCP tools and pollers all go through these — never
 * the database directly. Every mutation runs in a transaction, appends to logbook_entries
 * where it concerns a task, and publishes BoardEvents on the bus after commit.
 *
 * `actor` is "user" for UI-originated changes, or an agent label (e.g. "claude-code").
 * Throws AppError (NOT_FOUND, PLAN_REQUIRED, VALIDATION, CONFLICT).
 */
export interface Services {
  usage: UsageService;
  projects: ProjectsService;
  tasks: TasksService;
  plans: PlansService;
  links: LinksService;
  settings: SettingsService;
  /** Following what another board of the server changed for every board (ADR 0050). */
  shared: SharedService;
  board: BoardService;
  reviews: ReviewsService;
  labels: LabelsService;
  imports: ImportsService;
  attachments: AttachmentsService;
  /** Which images are in a cloud server's bucket. */
  imageCopies: ImageCopiesService;
  secrets: SecretsService;
  /** The same, on the server's own database: what every board on it shares (ADR 0034). */
  serverSecrets: SecretsService;
  /** The bot accounts of the GitHub Apps this server was ever connected to. */
  githubBots: GithubBotsService;
  /** What Cortex added to each machine's agent CLIs. */
  boardAccess: BoardAccessService;
  backup: BackupService;
  sail: SailService;
  recurring: RecurringService;
  customAutomations: CustomAutomationsService;
  automationRequests: AutomationRequestsService;
  logbook: LogbookService;
  stats: StatsService;
  /** What machines said was made in their checkouts and what their agents used (activity reports). */
  activity: ActivityService;
  /** Where each project is on each machine, as the machines last reported (project_folders). */
  projectFolders: ProjectFoldersService;
  notifications: NotificationsService;
  social: SocialService;
  suggestions: SuggestionsService;
  /** The skills Cortex holds and installs on its machines. */
  skills: SkillsService;
  /** On a machine: installing the board's skills in its agent apps. */
  skillSync: SkillSyncService;
  attention: AttentionService;
  repoPrReviews: RepoPrReviewsService;
  /** Orchestrate's requests for a new agent session on a task, which Task sessions runs. */
  taskSessions: TaskSessionsService;
  /** A cloud server's: the credentials of the owner's browsers, apps and machines. */
  devices: DevicesService;
  passkeys: PasskeysService;
  /** A cloud server's: what apps connected by signing in hold (ADR 0035). */
  connectorAccess: ConnectorAccess;
  /** The short codes a machine joins this board with. */
  joinCodes: JoinCodesService;
  /** The machines this board is connected to, as stored. */
  fleet: FleetService;
  /** How far the owner trusts each machine's agents (ADR 0046). */
  machineTrust: MachineTrustService;
  workPlaces: WorkPlacesService;
  /** Cortex's side of the tasks its machines hold: which machine each runs on, and how far its log is applied. */
  holds: HoldsService;
  /** Who is merging each task's pull request now, held in memory (ADR 0034). */
  mergeClaims: MergeClaims;
  /** What follows when a machine isn't heard from any more, and when it is again. */
  disconnects: DisconnectsService;
  /** A cloud board's picks of a machine for tasks on Any machine (ADR 0039). */
  machinePicks: MachinePicksService;
  /** A new install in a wiped machine's place. */
  replacements: ReplacementsService;
  /** A runner's side: which of its projects are which of Cortex's, and the log Cortex reads. */
  workingCopies: WorkingCopiesService;
  /** A runner's Sail, as its board sends it (fleet.md#sail-on-the-machine). */
  runnerSail: RunnerSailService;
  /** The approval gate of a cloud board and its machines (cortex.md#approval). */
  approvals: ApprovalsService;
}

/**
 * The checkout git finds from a folder, by its real path: null where it is in none, undefined where git can't say
 * (`askGitTop`).
 */
export interface GitTop {
  top: string | null | undefined;
}

export interface ProjectRef {
  projectId?: string;
  /** Absolute workspace path; matched by normalized workspace key. */
  workspacePath?: string;
  /** A git remote or `host/owner/repo`. The project's key on Cortex; on a runner, for when no path matches. */
  repository?: string;
  /**
   * In the cloud, the machine `workspacePath` is on: set only for a call that machine's runner passed on (ADR 0042),
   * which names a project with no repository by the machine and the folder (cortex.md#projects-by-machine-and-folder).
   */
  machineId?: string;
  /**
   * The git remote that machine's runner read from the folder's `origin`, never one the agent named: Cortex keeps it on
   * the folder's project, to offer keying it by the repository.
   */
  origin?: string;
  /** Git's answer for `workspacePath`, when it was asked already: left out, git is asked while everything else waits. */
  gitTop?: GitTop;
}

export interface ProjectsService {
  list(opts?: { includeArchived?: boolean }): Project[];
  get(id: string): Project;
  /**
   * While it moves to another board (ADR 0040), every change to the project or its tasks is refused with `why`; null
   * lets them through again. The move writes past it.
   */
  lockForMove(id: string, why: string | null): void;
  /** Why it, or a task of it, is on its way to another board; null when neither is. */
  lockedForMove(id: string): string | null;
  /** Whether the whole project is on its way, so nothing can be put into it: it can when only tasks of it are. */
  movingAway(id: string): boolean;
  /**
   * While single tasks move to another board (ADR 0059), every change to them is refused with `why`, their trash, purge
   * and move to another project too; null, for the same move, lets them through again. The move writes past it.
   */
  lockTasksForMove(moveId: string, taskIds: Iterable<string>, why: string | null): void;
  /** Why the task is on its way to another board, with its project or without; null when it isn't. */
  taskLockedForMove(id: string): string | null;
  /**
   * Finds a project by id, workspace path or repository. With autoCreate, an unknown path creates a project (title =
   * folder name) and a match on an archived project unarchives it. On Cortex the id, the repository, or a path with the
   * machine it is on name one: a path alone throws NEEDS_RUNNER. On a runner a path wins, and a repository several
   * projects have is refused (VALIDATION, naming them) rather than guessed at.
   */
  resolve(ref: ProjectRef, opts?: { autoCreate?: boolean }): Project;
  /** Whether `ref` names a project here, archived ones included. Never throws: what can't name one here is unknown. */
  knows(ref: ProjectRef): boolean;
  /**
   * resolve with autoCreate, also saying whether the project was just made, so MCP results can flag it. A path
   * inside a linked git worktree matches (or creates, at its root) the main checkout's project, unless a project
   * is bound to the worktree itself or a folder in it.
   */
  resolveOrCreate(ref: ProjectRef): { project: Project; created: boolean };
  /**
   * Throws CONFLICT if an active project with the same workspace key exists (in the cloud, the same repository); an
   * archived one is unarchived and returned instead. Appends to the end of the lane order.
   */
  create(input: CreateProjectInput): Project;
  /**
   * Keeps the address read from the project's folder. Does nothing when the project has one by now, or another folder
   * than the one it was read from.
   */
  fillRepository(id: string, workspaceRoot: string, address: string): void;
  /**
   * In the cloud: `folder` on that machine has this git `origin` by now. The repository it names is kept on the project
   * the folder is the key of, if any (`Project.onMachine.remote`), until it is keyed by it (fleet/cortex/folderProjects.ts).
   * Null when the machine looked and the folder has none: one kept before is forgotten.
   */
  noticeRemote(machineId: string, folder: string, origin: string | null): void;
  /**
   * Keys a folder project by the remote noticed in its folder; its **Runs on** stays. Null when it no longer is that
   * folder with that remote, is being moved, or another project here has the repository.
   */
  keyByRemote(id: string, noticed: ProjectOnMachine): Project | null;
  /** The project keyed by that very folder on the machine, archived ones too; null for none. */
  ofFolder(machineId: string, folder: string): Project | null;
  update(id: string, input: UpdateProjectInput): Project;
  /**
   * A task's machine choice in the project as it is stored: null for this machine, or the machine's id. Throws
   * VALIDATION for a machine the board doesn't have, and CONFLICT for one known not to have the project's folder, unless
   * `notSetUp` lets it wait for that.
   */
  machineChoice(projectId: string, runOn: string | null, opts?: { notSetUp?: boolean }): string | null;
  /**
   * With one machine connected, makes it the choice of every project that has none, or whose machine has left. Called
   * once a board's machines are as the server lists them; nothing changes with none or several.
   */
  followOnlyMachine(): void;
  /**
   * Records the T3 Code project a project's threads start in (null forgets it). Not part of `update`: the board reads
   * it from T3 Code's own folder match, and a runner stores what it matched (fleet/runner/t3Projects.ts).
   */
  setT3Project(id: string, t3ProjectId: string | null): Project;
  /** The address `update` would store for `repository`. Refuses what it would refuse: no address, or another project's. */
  repositoryFor(id: string, repository: string): string;
  /**
   * The user's edit of the project's checklist (docs/features/fleet.md#a-projects-checklist). Not part of `update`, which
   * agents' tools call: only the board's own REST route and `projects checks set` do, and that takes the user's yes from an agent.
   */
  setChecklist(id: string, input: SetProjectChecklistInput): Project;
  /**
   * Adds what the agent proposed as drafts (proposeChecks), with where it came from: the stack it read, the machine
   * whose checkout that was, and the verify step it found or suggested.
   */
  proposeChecks(
    id: string,
    proposed: readonly ProjectCheckFields[],
    source: ChecklistSource,
  ): { project: Project; capped: number };
  /** Keeps the verify step's last run on a merged branch with the checklist (Review PRs' base-merge check). */
  recordLastVerify(id: string, lastVerify: LastVerifyRun): void;
  /**
   * The General project, a lane with no folder for work that belongs to no code project. Unarchives it, and
   * creates it again when it was deleted (or never made).
   */
  general(): Project;
  /** The General project as it is now (null when it was never made or is gone), changing nothing. */
  findGeneral(): Project | null;
  /** Server start: makes the General project the first time only, so one the user archived or deleted stays so. */
  ensureGeneral(): void;
  /** Sets lane order to the given id order. */
  reorder(ids: string[]): void;
  /** Hard delete, cascading to tasks. */
  delete(id: string): void;
  /** The ids of every task `delete` would take with it: archived ones too, and those in the trash. */
  allTaskIds(id: string): string[];
  /** Where the project would run once `patch` is made: with none chosen that can be the only machine there is. */
  runOnWith(id: string, patch: Pick<UpdateProjectInput, "runOn" | "repository">): string | null;
}

export interface TaskQuery {
  projectId?: string;
  status?: TaskStatus;
  /** Only the tasks flagged for Sail. */
  flagged?: boolean;
  /** Leaves out the tasks of an archived project, as the board does. */
  onBoard?: boolean;
  includeArchived?: boolean;
  /** Matches title, description, "#number", ticket keys and labels, case-insensitively. */
  query?: string;
  /** Tasks carrying any of these labels (normalised before matching). */
  labels?: string[];
  attentionOnly?: boolean;
  /** Children of this epic (an id). */
  epicId?: string;
}

export interface TasksService {
  /**
   * Another one after every change to what the board keeps, for keeping what was worked out from tasks until then
   * (db/repos/changes.ts). Null inside a write, whose rows may be rolled back.
   */
  stamp(): string | null;
  summaries(query?: TaskQuery): TaskSummary[];
  /** The tasks that have every word of a search only with the words of their description (`descriptionSearch.ts`). */
  searchDescriptions(search: string, opts?: { includeArchived?: boolean }): DescriptionHit[];
  /** Reads the board's tasks ahead, a few at a time, so that what asks for all of them next has them at once. */
  readAhead(): Promise<void>;
  summary(id: string): TaskSummary;
  detail(id: string): TaskDetail;
  /** When the latest Logbook entry written by none of `exceptActors` happened, or null when there is none. */
  lastActivityAt(id: string, exceptActors: string | readonly string[]): string | null;
  /** Accepts a uuid, "#42" or "42", and a machine-numbered task's "#E7" or "E7" in any case. */
  resolveId(ref: string): string;
  /**
   * Brings the epics up to date with the tasks they have, after tasks of theirs left the board outside a write of the
   * services (a move to another board); every epic when `ids` is left out.
   */
  syncEpics(actor: string, ids?: readonly string[]): void;
  /**
   * Lands in "planned" when `plan` is given (with ≥1 step), else "backlog". Appends to the end of the column.
   * With `sourceUrl` (a ticket key or URL, or a GitHub issue or milestone URL) the task is titled and linked after the issue and
   * an import is left pending; throws VALIDATION when the source isn't recognised. The caller starts the import.
   */
  create(input: CreateTaskInput, opts?: CreateTaskOptions): TaskDetail;
  /** Creates an epic and puts the given tasks in it, all or nothing. */
  createEpic(input: Omit<CreateTaskInput, "kind" | "epicId" | "plan">, taskIds: string[], actor: string): TaskDetail;
  /**
   * Turns a task into an epic, for an import that found one. Returns why it can't (it is in an epic, has a plan, is
   * archived, closed, flagged for Sail or a priority), or null once it is an epic (or already was one).
   */
  makeEpic(id: string, actor: string): string | null;
  /** The open task whose own work is on the branch, in any project of the repository (services/targets.ts). */
  taskOnBranch(branch: string, projectId: string): TaskRef | null;
  /**
   * `byUser`: the owner at a browser asks. Only they change where a started task's work goes, so every other caller
   * leaves it out. A `targetBranch` has been asked of the git host by the caller (Integrations.checkTargetBranch).
   * `usersWord`: `input` says what the user told the caller to set, as the connector does. `autoMerge: true` from either
   * signs off every request PR reviewers have made so far, and changing it from true takes their sign-offs back; from
   * anybody else it only sets the flag.
   */
  update(
    id: string,
    input: UpdateTaskInput,
    actor: string,
    opts?: { byUser?: boolean; usersWord?: boolean },
  ): TaskDetail;
  /**
   * The user signs off what PR reviewers asked a person to settle: `requests`, as they were shown, each on its own pull request, and no other,
   * since a review may have asked for more meanwhile. The caller has checked that it is the user. Throws CONFLICT when no
   * review of the task's open pull requests asks for one of them.
   */
  signOff(id: string, requests: readonly SignOffRequest[], actor: string): TaskDetail;
  /**
   * Sets an epic's delivery. `integration` needs the branch, which the caller has already created on origin, or, for
   * one the epic takes as it is (`adopted`), found there (see Integrations.setEpicDelivery). Going back to `main`, or to
   * another branch, is refused once one of the epic's tasks has started, since its branch and pull request already target
   * the integration branch. `byUser` as for `update`. `found`: the board's own branch was there before this asked for it,
   * which is refused unless the epic was delivered through it earlier: somebody else made it.
   */
  setDelivery(
    id: string,
    delivery: EpicDelivery,
    branch: string | null,
    actor: string,
    opts?: { adopted?: boolean; found?: boolean; byUser?: boolean },
  ): TaskDetail;
  /**
   * Sets where the task runs (contracts runOn.ts): a connected machine's id, `here`, or null to follow its project.
   * Only the user sets it. Refused (CONFLICT) once the task has started or while a machine holds it, and
   * (VALIDATION) for an epic, a manual or archived task, or a machine the board doesn't have. `placing`: the user's
   * pick for a started task no machine holds, whose hold comes in the same write (contracts `goesAtPick`). `notSetUp`:
   * also machines known not to have the project's folder, for which the task then waits.
   */
  setRunOn(
    id: string,
    runOn: string | null,
    actor: string,
    opts?: { afterStart?: boolean; placing?: boolean; notSetUp?: boolean },
  ): TaskDetail;
  /**
   * Status change and/or reorder. Throws PLAN_REQUIRED when leaving "backlog" without plan steps.
   * Moving a closed task out of Done clears its resolution. An epic's status can't be moved, except to reopen a closed
   * one (any status but Done: it clears the resolution and re-derives from its tasks) or to mark an integration epic's
   * branch merged (Done). `because` adds fields to the status_changed event
   * payload, for automatic moves that should say why (e.g. `{ mergedPr: "owner/repo#12" }`); it cannot override
   * from/to/clearedResolution.
   * Entering Review from any status but Done, with all its PRs finished and one merged, is followed by a second
   * move to Done by actor "github" (see LinksService.setSnapshot); the returned summary is then in Done.
   */
  move(id: string, input: MoveTaskInput, actor: string, because?: Record<string, unknown>): TaskSummary;
  /**
   * Closes the task with a resolution and moves it to Done, without the plan check `move` applies.
   * completed/duplicate need `byTaskId` (an existing other task); wont_do must not have one. An epic is closed the
   * same way (not against one of its own tasks): its open unarchived tasks are closed with it as wont_do, and it stays
   * in Done until it has open work again (see syncEpicStatus). `because` adds fields to the closed event payload.
   */
  close(id: string, input: CloseInput, actor: string, because?: Record<string, unknown>): TaskDetail;
  /**
   * Archives a finished epic (every unarchived task Done) together with those tasks, in one write, and returns how
   * many tasks went with it. The epic keeps its Done status: archiving the tasks one by one through `update` would
   * leave it with none counted and send it to Backlog. Throws VALIDATION for a task that isn't an epic, an archived
   * epic, one with an open task, or one that isn't in Done.
   */
  archiveFinishedEpic(id: string, actor: string): number;
  addNote(id: string, text: string, actor: string): LogbookEntry;
  /**
   * Moves tasks to the trash (task-lifecycle.md#deleting) in one write and returns the ids that went, for Undo. An
   * epic's tasks go with it when `withTasks`, stamped the same so restoring it brings them back; otherwise they are
   * left as loose tasks. Only the user deletes: no MCP tool calls this.
   */
  delete(ids: readonly string[], opts: { withTasks?: boolean }, actor: string): string[];
  /**
   * Brings tasks back out of the trash in one write, each to the end of its lane, an epic with the tasks deleted
   * together with it. A task that is already back is skipped, so a stale Undo still restores the rest; one purged
   * since is NOT_FOUND. Returns the ids restored.
   */
  restore(ids: readonly string[], actor: string): string[];
  /** The trash, most recently deleted first. */
  trash(): TrashedTask[];
  /**
   * Removes trashed tasks for good with their Logbook, plan and links (an epic with the tasks deleted with it).
   * Tasks closed against one keep their resolution but lose the pointer. Throws NOT_FOUND for one not in the trash.
   */
  purge(ids: readonly string[], actor: string): void;
  /** Purges what has been in the trash longer than the retention setting; returns how many tasks went. */
  purgeExpired(): number;
}

export interface CloseInput {
  resolution: TaskResolution;
  byTaskId?: string;
}

/** A step that replacing the plan would delete. `label` is its "phase.step" position before the call. */
export interface PlanDeletion {
  label: string;
  title: string;
  status: StepStatus;
  hasNotes: boolean;
  /** Every step of its phase is deleted too. */
  phaseDropped: boolean;
}

/** In-place edits to a plan. Refs (`2.3` labels, step/phase ids, phase numbers) resolve against the plan before any edit. */
export interface PlanUpdateInput {
  steps?: Array<
    StepPatch & {
      step: string;
      /** Where the step goes: a phase (number or id, appended) and/or next to another step (`before`/`after`, a step ref). */
      move?: { phase?: string; before?: string; after?: string };
    }
  >;
  phases?: Array<{ phase: string; title: string }>;
}

export interface PlansService {
  /**
   * Replaces the plan. Phases/steps given with an existing `id` are kept (status and
   * timestamps preserved unless overridden); others are created; missing ones are deleted.
   * Throws VALIDATION if the plan has no steps or a phase has none (so a plan can't be cleared this way).
   * With `protectStarted`, throws CONFLICT instead of deleting a step that isn't `todo` or has notes, or all of a
   * phase's steps while other existing steps are kept (a partial update, not a rewrite).
   */
  setPlan(taskId: string, plan: PlanInput, actor: string, opts?: { protectStarted?: boolean }): TaskDetail;
  /** The steps `setPlan` would delete for this input, in plan order. Writes nothing. */
  deletionsOf(taskId: string, plan: PlanInput): PlanDeletion[];
  /**
   * Patches steps and renames phases in place, nothing else changes. All-or-nothing: one bad ref or
   * move changes nothing. One Logbook entry per change, as the single edits log.
   */
  updatePlan(taskId: string, input: PlanUpdateInput, actor: string): TaskDetail;
  addPhase(taskId: string, title: string, actor: string, opts?: { afterPhaseId?: string }): PlanPhase;
  updatePhase(phaseId: string, patch: { title: string }, actor: string): PlanPhase;
  deletePhase(phaseId: string, actor: string): void;
  addSteps(phaseId: string, steps: PlanStepInput[], actor: string, opts?: { afterStepId?: string }): PlanStep[];
  /** Sets started_at on first in_progress, completed_at on done/skipped (cleared when reopened). */
  updateStep(stepId: string, patch: StepPatch, actor: string): PlanStep;
  moveStep(
    stepId: string,
    to: { phaseId?: string; beforeId?: string | null; afterId?: string | null },
    actor: string,
  ): PlanStep;
  deleteStep(stepId: string, actor: string): void;
  /** Accepts a step id or a 1-based "phase.step" label like "2.3". */
  resolveStepId(taskId: string, ref: string): string;
}

/** What a poller stores on a link: PR, T3 thread, issue or agent session state. */
export type LinkSnapshot = PrSnapshot | T3ThreadSnapshot | IssueSnapshot | AgentSessionSnapshot;

/** What only the board itself can record on a link, never an agent over MCP or REST. */
export interface AddLinkOptions {
  /** A session the board started in a named Windows Terminal window, `<brand>-<task number>` (see isTaskWindowName). */
  window?: string;
  /** A T3 thread the user opened to ask about finished work: the board never messages it (see implementingThread). */
  role?: "followup";
  /** A T3 thread the board started to plan several tasks: it gets none of a task's work (see implementingThread). */
  planning?: true;
  /** Classify a ticket with this system only, for a key the board knows belongs to it (an import's child). */
  ticketSystem?: string;
  /** The board adds this link by itself (a key in the title), so a rename may take it away again. */
  auto?: boolean;
}

/** What only the board itself can ask of a task's creation, never an agent over MCP or REST. */
export interface CreateTaskOptions {
  /** Read `sourceUrl` as a ticket of this system only, so a key two systems match isn't taken for the other. */
  ticketSystem?: string;
  /** The number the task takes, in place of the next one of this board's counter: one a runner was given or made. */
  number?: { prefix: string; number: number };
  /**
   * Where it runs, in the same write, so nothing sees the task without it. As `setRunOn` takes it with `notSetUp`: a new
   * task may wait for its project to be set up there. Any other refusal makes no task.
   */
  runOn?: string | null;
}

/** When a snapshot was read, for one that came back later than it was asked for (a machine's answer, T3's poll, a PR's read). */
export interface SnapshotRead {
  /**
   * When the read was asked for: stored as the link's `syncedAt`, so a word asked before a run ended counts as before it
   * however late it is stored (liveAgentLinks). A read asked before the one stored already is dropped. A PR's head and
   * changes (`headSeenAt`, `PrChanges`) are stamped as the read is stored all the same.
   */
  readAt?: string;
  /** The machine it was read on, by its instance id: dropped when the session or thread is linked on another since. */
  machineId?: string;
}

export interface LinksService {
  /**
   * Idempotent on (task, kind, url); linking a URL again with another label renames it. Infers kind via classifyLink when omitted. An `agentSession` is one link per
   * harness and session id; the board links sessions it starts itself (Sail's headless runs) the same way an
   * agent links its own, and the folder may be anywhere, such as a worktree outside the project.
   */
  add(taskId: string, input: LinkInput, actor: string, opts?: AddLinkOptions): TaskLink;
  /**
   * Puts the web pages `text` names in the task's links as its mockups. One linked already isn't added again, only named
   * as a mockup when it isn't, and dated anew: the pages of the last request are the newest, the first it names ahead. Pull requests, issues, tickets, threads and links to a task of the board are no mockups.
   */
  addMockups(taskId: string, text: string, actor: string): void;
  remove(linkId: string, actor: string): void;
  /**
   * Removes the task's link that `value` names: a link id, a URL, or a ticket key (any URL of the ticket counts too).
   * Returns the removed link; throws NOT_FOUND when the task has no such link.
   */
  unlink(taskId: string, value: string, actor: string): TaskLink;
  /**
   * Removes the links the board added by itself for a ticket key in the title (`auto`) whose key is not in `keep`.
   * Links added on request are never touched.
   */
  removeAutoTickets(taskId: string, keep: readonly TicketRef[], actor: string): void;
  get(linkId: string): TaskLink;
  /** Links of a kind on non-archived tasks — for pollers. */
  listByKind(kind: TaskLink["kind"]): TaskLink[];
  /** How many T3 threads were ever linked to a task, unlinked ones included. Only ever grows. */
  threadsLinked(taskId: string): number;
  /**
   * Stores a poller snapshot. Publishes task.upserted only when the snapshot changed. A PR that just became merged
   * or closed moves its task from Review to Done (actor "github") once all its PRs are finished and one merged.
   * Because only that transition triggers it:
   * - a link with no snapshot yet whose first successful poll sees "merged" counts as the merge, so after polling
   *   was off or gh was unauthenticated for a while, several Review tasks can move to Done at once;
   * - a merge seen while the task was not in Review (e.g. still In Progress) is used up here; `TasksService.move`
   *   completes the task instead when it later enters Review.
   */
  setSnapshot(linkId: string, snapshot: LinkSnapshot | null, opts?: SnapshotRead): void;
  /**
   * A read of this session or thread that failed. On a Planned task, one that isn't known to be at work may have been
   * given some since, so Start planned waits (`liveAgentLinks`) until it is read again. A session becomes unknown, which
   * no thread speaks for: one with an old word would go by its thread's, though it may run in a terminal by now. A
   * thread keeps its snapshot but loses `syncedAt`, unless it is settled or archived, which stays done. Any other
   * task's is left alone.
   */
  readFailed(linkId: string, read: Required<SnapshotRead>): void;
  /**
   * The time to stamp a read of links' state with as it is asked (`SnapshotRead.readAt`): on the clock runs end by
   * (`Core.stamp`), which never goes back, so a read asked before a run ended is never stamped after it.
   */
  readStamp(): string;
  /** The session and thread links of the tasks that are on a machine, archived ones aside, with the machine's id. */
  agentsOnMachines(): Array<{ machineId: string; link: TaskLink }>;
  /**
   * The session and thread links that name this machine (its instance id) and are read there whoever holds their task:
   * those of epics, which no machine holds, and of Backlog and Planned tasks, whose planning chats run wherever the user
   * opened them, may wait for an answer, and hold Start planned back until they are done. Another open task's also when it was never read, and any other's only while the last word is that an agent works.
   */
  namingMachine(instanceId: string): TaskLink[];
  /** Session and thread links with no status yet, those of archived tasks too: what a bring or a restore leaves. */
  unreadAgents(): TaskLink[];
  /**
   * Puts a session or thread link on the machine that turned out to have it, with what it said of it, unless the link
   * changed since it was asked (`was`: the machine it named then). Whether it did.
   */
  foundOn(
    linkId: string,
    found: { was: string | null; machine: LinkMachine; snapshot: LinkSnapshot; readAt: string },
  ): boolean;
  /** Records or forgets the named window a board-started session runs in (see AddLinkOptions). */
  setWindow(linkId: string, window: string | null): void;
  /** When each pull request fact began on these links (see nextPrChanges); links with none are left out. */
  prChanges(linkIds: readonly string[]): Map<string, PrChanges>;
}

export interface SettingsService {
  get(): AppSettings;
  /** A time zone in it switches this process's clock and starts the schedules from now. A cloud server's only. */
  update(input: UpdateSettingsInput): AppSettings;
  /** The settings as `update` would leave them, with nothing changed; it refuses what that would refuse. */
  preview(input: UpdateSettingsInput): AppSettings;
  /** Sets the time zone only while there is none, so that two browsers can't overwrite each other. */
  fillTimeZone(zone: string): FillTimeZoneResult;
  /** When the time zone last moved the clock (an instant), or null: a schedule's slots before it aren't owed. */
  timeZoneChangedAt(): string | null;
  /** The server's time zone was set to `zone`, on this board or another: says so, and starts the schedules again if it `moved` the clock. */
  timeZoneIs(zone: string, moved: boolean): void;
  /** The stored T3 token (server-side only). */
  t3Token(): string | null;
  /**
   * What the stored token allows: `operate` starts threads, `read-only` only reads them; null when not known (a token
   * pasted as it is). Cleared whenever the token changes.
   */
  t3Access(): T3Access;
  setT3Access(access: T3Access): void;
  /** Whether an upgraded install still has providers to add from detection (providers.ts seedFromDetection). */
  providersSeedPending(): boolean;
  clearProvidersSeed(): void;
}

export interface OpenRoundOptions {
  trigger: ReviewTrigger;
  actor: string;
  /** Open a manual round even past the round limit (the user's explicit request). */
  force?: boolean;
}

export interface ReviewsService {
  /** Rounds oldest first, with findings. */
  list(taskId: string): TaskReview[];
  /** The task's override, else the global setting. */
  effectiveAutoReview(taskId: string): boolean;
  /** The project's override, else the global setting. */
  skillFor(taskId: string): ReviewSkillRef;
  /**
   * That skill as the review prompts give it, found by its name: the board's text (the copy the machine holding the
   * task has), else one only a machine has, by name.
   */
  briefSkillFor(taskId: string): ReviewBriefSkill;
  /** The board reviewer's model and provider for the task (its override, the project's, the board's), or a refusal. */
  boardReviewerModel(taskId: string): OperationResolution;
  /** What the review brief says about the reviewer subagent's model, or null while nothing above the task's sets one. */
  modelLineFor(taskId: string): string | null;
  /**
   * Opens the next round as pending. An unfinished latest round is reused: a pending one is returned as is
   * (a move onto a manual round starts a new cycle), a stalled or failed one goes back to pending. A move
   * starts a new cycle; manual rounds past the cycle's limit throw VALIDATION unless forced. Throws CONFLICT
   * while a round is running.
   */
  openRound(taskId: string, opts: OpenRoundOptions): TaskReview;
  /** openRound inside an existing write (for tasks.move). */
  openRoundIn(taskId: string, opts: OpenRoundOptions, fx: Effects): ReviewRecord;
  /**
   * Records findings on a round (default: the latest unsubmitted one, opening one if none is). Throws CONFLICT
   * when that round was already submitted.
   */
  submit(taskId: string, input: SubmitReviewInput, actor: string): TaskReview;
  /** Accepts a finding id or a "R2.3" label. wont_fix needs a note; "open" reopens. */
  resolveFinding(taskId: string, ref: string, input: ResolveFindingInput, actor: string): ReviewFinding;
  /** Rounds in a status on non-archived tasks, oldest first (for the board's fallbacks). */
  roundsWithStatus(status: ReviewRoundStatus): ReviewRecord[];
  /** Records that the board asked the task's T3 thread to run the round. False when it's no longer pending. */
  markNudged(reviewId: string, actor: string): boolean;
  /**
   * For the board's own fallbacks: running, stalled, failed or back to pending. With `from`, only applies when
   * the round is still in one of those statuses (checked in the same transaction) and returns null otherwise.
   */
  setRoundStatus(
    reviewId: string,
    status: Exclude<ReviewRoundStatus, "submitted">,
    opts: { actor: string; error?: string; from?: ReadonlyArray<ReviewRoundStatus> },
  ): TaskReview | null;
}

export interface LabelsService {
  /** Labels on active tasks, by name, with counts and colour overrides. */
  usage(): LabelUsage[];
  /** Colour overrides by label. */
  colors(): Record<string, number>;
  /** Sets a label's colour override (the label need not be in use); returns all overrides. */
  setColor(label: string, hue: number): Record<string, number>;
  /** Drops the override so the label takes its hashed hue again; returns all overrides. */
  clearColor(label: string): Record<string, number>;
}

/** What an import found out about an issue. */
export interface ImportResult {
  title: string;
  description: string | null;
  /** Raw label suggestions; normalised, deduped and capped when applied. */
  labels: string[];
  /**
   * Set when the issue is an epic (a ticket that is an epic, a GitHub issue with sub-issues): the task becomes an epic and its
   * children become tasks in it. `children` are their ticket keys or issue URLs, at most IMPORT_CHILDREN_MAX of them;
   * `total` is how many the issue has.
   */
  epic?: { children: string[]; total: number };
}

/** What completing an import set off. */
export interface ImportCompletion {
  /** Tasks created for the epic's children, each with its own pending import to start. */
  childImports: string[];
}

/** The background fill-in of tasks created from a ticket or a GitHub issue (see CreateTaskInput.sourceUrl). */
export interface ImportsService {
  get(taskId: string): ImportRecord | null;
  /** Pending imports on non-archived tasks, oldest first. */
  pending(): ImportRecord[];
  /** Counts a run against the import. Null when it is no longer pending (finished, or its task is gone). */
  claim(taskId: string): ImportRecord | null;
  /** Records the machine a pending import was sent to, which the task shows. */
  sentTo(taskId: string, machine: { machineId: string; name: string }): void;
  /**
   * Records why a pending import waits, while no machine can run it; it starts again when one can. Nothing changes when
   * it already waits for that reason. The machine it was sent to before stays recorded (`machineId`).
   */
  wait(taskId: string, reason: string): void;
  /**
   * Applies the result and marks the import done. The title is replaced only while it is still the placeholder and
   * the description only while empty, so edits made during the fetch stand; labels are added to the task's. An
   * epic's result turns the task into an epic and fills it with its children (see ImportResult.epic).
   */
  complete(taskId: string, result: ImportResult): ImportCompletion;
  /** Marks the import failed with the reason; the card shows it as a warning. */
  fail(taskId: string, error: string): void;
  /**
   * Puts a failed (or stuck pending) import back to pending with a fresh attempt count. Throws CONFLICT when it is
   * done. Starting it again is the caller's job; one already running ignores that.
   */
  retry(taskId: string, actor: string): void;
}

export interface BoardService {
  snapshot(): BoardSnapshot;
}
