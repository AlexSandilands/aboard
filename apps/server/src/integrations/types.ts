import type { InFlight } from "../fleet/runner/types.ts";
import type { ModelPriceService } from "./usage/modelPrices.ts";
import type { GithubApp } from "./git/githubApp.ts";
import type { T3ThreadUsage } from "./usage/t3Usage.ts";
import type { RepoGate } from "../sail/repoGate.ts";
import type {
  AgentHarness,
  AgentModels,
  LinkStatusReply,
  LinkStatusRequest,
  ProviderLimits,
  ProviderLimitsResponse,
  AskSettingsInput,
  AskSettingsResult,
  BucketStatus,
  EpicDelivery,
  ProjectBranches,
  ConnectT3Result,
  GitHostStatus,
  LinkInput,
  MergeMethod,
  MergePrInput,
  Project,
  ProvidersStatus,
  ResumeCommand,
  ResumeMode,
  ResumeResult,
  ResumeSessionInput,
  SessionLaunchOptions,
  StartCustomHandoffInput,
  StartCustomHandoffResult,
  StartSessionInput,
  StartSessionResult,
  StartT3ThreadInput,
  SailPlace,
  SailWork,
  T3IntegrationStatus,
  T3LaunchOptions,
  T3ModelCatalog,
  T3ProjectCandidate,
  UpdatedProject,
  UpdateProjectInput,
  TaskDetail,
  TaskLink,
  TerminalInfo,
  MachinePick,
  PlannedPicks,
  NotStarting,
  MoveCheck,
  StoppedWork,
} from "@repo/contracts";
import type { SailRecovery } from "../services/sail.ts";
import type { RunToolsContext } from "../mcp/runTools.ts";
import type { PrAgentHints } from "./git/gitHost.ts";
import type { FleetIntegration } from "../fleet/cortex/index.ts";
import type { BridgeChannel } from "../fleet/runner/bridgeChannel.ts";
import type { FolderLooks } from "../fleet/runner/folderLooks.ts";
import type { FolderRules } from "../fleet/runner/projectFolders.ts";
import type { Checkouts } from "../fleet/runner/checkouts.ts";
import type { MachineJobs } from "../fleet/runner/jobs.ts";
import type { LoginDetector } from "../fleet/runner/logins.ts";
import type { MachineFixes } from "../fleet/cortex/fixes.ts";
import type { PlanningLaunch } from "../fleet/cortex/planningLaunch.ts";
import type { FolderProjects } from "../fleet/cortex/folderProjects.ts";
import type { MachineProjects } from "../fleet/cortex/projects.ts";
import type { ProjectChecks } from "../fleet/cortex/projectChecks.ts";
import type { BoardAccesses } from "../fleet/cortex/boardAccess.ts";
import type { SkillSyncs } from "../fleet/cortex/skillSyncs.ts";
import type { ActivityReports } from "../fleet/cortex/activityReports.ts";
import type { LinkRepair } from "../fleet/cortex/linkRepair.ts";
import type { KindDetector } from "../fleet/runner/machineKind.ts";
import type { ReadinessDetector } from "../fleet/runner/readiness.ts";
import type { RunnerT3Projects } from "../fleet/runner/t3Projects.ts";
import type { RemoteWork } from "../fleet/cortex/remoteWork.ts";
import type { MachineProvidersIntegration } from "../fleet/cortex/machineProviders.ts";
import type { RunnerWork } from "../fleet/runner/runnerWork.ts";
import type { SailSync } from "../fleet/cortex/sailSync.ts";
import type { RunnerInteractive } from "../fleet/runner/runnerInteractive.ts";
import type { RunnerRelease } from "../fleet/runner/runnerRelease.ts";
import type { TaskStopper } from "./agents/stopTask.ts";
import type { HeldFreshness } from "../fleet/cortex/freshness.ts";
import type { FleetSync } from "../fleet/cortex/sync.ts";
import type { SelfUpdater } from "../fleet/runner/selfUpdate.ts";
import type { MergeTaskPrResult } from "./git/mergeTaskPr.ts";
import type {
  SessionTranscript,
  SessionTranscriptReader,
  TranscriptRead,
  TranscriptRef,
} from "./agents/sessionTranscript.ts";
import type { TaskThreadInput, TaskThreadLaunch, ThreadLink } from "./t3/t3.ts";
import type { TaskLaunchInput, TaskLaunched } from "./agents/taskLaunch.ts";
import type { SeenAgents } from "../fleet/runner/share.ts";

/** A runner's own state, for the machine API (docs/features/fleet.md#status-and-logins). */
export interface RunnerHost {
  logins: LoginDetector;
  /** What a CLI session here would find: tmux and each CLI in use on a login shell's PATH, and the OS. */
  readiness: ReadinessDetector;
  /** Laptop, desktop or server. */
  kind: KindDetector;
  updater: SelfUpdater;
  /** One `git fetch` at a time per repository on this machine, for every store's runs and checks alike. */
  repoGate: RepoGate;
  /** How this runner asks its Cortex something, and how a read of its change log waits for more. */
  bridge: BridgeChannel;
  /** Clones of the board's projects in the runner's data dir; a runner's projects are folders the user chose (ADR 0019). */
  checkouts: Checkouts;
  /** How a folder the user names here is checked before it becomes a project's checkout (ADR 0019). */
  folders: FolderRules;
  /** Looks the configured folders up without holding the runner on one that doesn't answer. */
  folderLooks: FolderLooks;
  /** The work this runner is doing for its board on tasks it holds. */
  jobs: MachineJobs;
  work: RunnerWork;
  /**
   * What this runner is doing now: its runs (those the board sent are kept as its own while they go) and the
   * commands and scripts the board started, which an update or a restart would cut short just the same.
   */
  workInFlight(): number;
  /** The same for every store of the machine (ADR 0038): what an update or a restart waits for. */
  machineWorkInFlight(): number;
  /** `workInFlight`, and the agents among it. */
  inFlight(): InFlight;
  /** The same for every store of the machine: what Cortex asks for. */
  machineInFlight(): InFlight;
  /** Registers how the server is stopped so its service starts it again, after an update. */
  onRestart(restart: () => void): void;
  /** Threads in this machine's T3 Code and the folders of CLI sessions, for tasks it holds. */
  interactive: RunnerInteractive;
  /** Each project's checkout as a project in this machine's T3 Code: matched, or added when the user asks. */
  t3Projects: RunnerT3Projects;
  /** Gives a held task back to the board, refusing while it is busy here and cleaning up its worktrees when asked. */
  release: RunnerRelease;
  /** Stops what works on a task on this computer. */
  stopper: TaskStopper;
  /** What this runner last read of the threads and sessions its runs started, for its count of agents at work. */
  seenAgents: SeenAgents;
}

/** Optional external integrations (git hosts such as GitHub via gh, T3 Code). Every method degrades gracefully. */
export interface Integrations {
  t3Status(): T3IntegrationStatus;
  /** Each git host kind's CLI and sign-in, as last read. */
  gitHostStatuses(): GitHostStatus[];
  /** Cortex's GitHub App (ADR 0034), which its GitHub calls go through while one is connected; null in any other role. */
  githubApp: GithubApp | null;
  /**
   * The `gh` of the user's own computer, read now: what Cortex reaches GitHub with while no app is connected (ADR 0049).
   * Null where it never runs one.
   */
  checkGh(): Promise<GitHostStatus | null>;
  /**
   * Looks at that `gh` again in the background, unless it was just looked at, and tells the open pages when it was signed
   * in or out since. For what asks often while GitHub isn't reached, and can't wait for it.
   */
  lookAgainAtGh(): void;
  /** Whether a git host is signed in to for the repository at this address, on the last status read. */
  reachesRepository(address: string): boolean;
  /** Whether an unfinished PR on the host keeps a Review task from Done (see GitHost.holdsTasks). */
  prHostHoldsTasks(host: string): boolean;
  /** The commands an agent fixing the PR runs, in its host's CLI (GitHost.agentHints). */
  prAgentHints(pr: { host: string; repo: string; number: number }): PrAgentHints;
  /** Board-served run tools: the live run tokens and the git host their tools read (`/mcp/run`). */
  readonly runTools: RunToolsContext;
  /** The machines connected to this server: joining, their links and updates. */
  readonly fleet: FleetIntegration;
  /** What this server answers a board with when it is a runner. */
  readonly runnerHost: RunnerHost;
  /** Cortex's hand-overs of tasks to its machines, and the machines' logs it reads. */
  readonly fleetSync: FleetSync;
  /**
   * Stops what works on a task, wherever that is (fleet.md#stopping-a-running-task): on the machine holding it, else on
   * this computer. The task itself stays as it is. Answers what was stopped and what wasn't, as short phrases.
   */
  stopTask(taskId: string, reason: string): Promise<StoppedWork>;
  /** Whether Cortex has read each machine's log since a wake, so its held tasks can be judged (fleet/cortex/freshness.ts). */
  readonly heldFreshness: HeldFreshness;
  /** The board's Sail sent to the machines that run their own, and what each has of it. */
  readonly sailSync: SailSync;
  /** Cortex's work on its machines: runs, commands and transcripts for the tasks they hold. */
  readonly remoteWork: RemoteWork;
  /** Each connected machine's agent CLIs, models and plan limits, as it last said (docs/features/plan-limits.md). */
  readonly machineProviders: MachineProvidersIntegration;
  /** Each project's folder on a board's machines: what they report, checking a folder, setting one up (ADR 0019). */
  readonly machineProjects: MachineProjects;
  /** Folders on machines as projects: adding one, and keying a folder project by the repository its folder has gained. */
  readonly folderProjects: FolderProjects;
  /** One planning session for several of a project's tasks, on the machine the owner picks (ADR 0064). */
  readonly planning: PlanningLaunch;
  /** Each project's checklist: an agent proposing it, the board running it on each machine (docs/features/fleet.md#a-projects-checklist). */
  readonly projectChecks: ProjectChecks;
  /** The board's skills on each machine: sending them, what each answered (docs/features/mcp.md#the-boards-skills). */
  readonly skillSyncs: SkillSyncs;
  /** The board's MCP server in each machine's agent CLIs (docs/features/mcp.md#board-access). */
  readonly boardAccess: BoardAccesses;
  /** The card's Fix and Fix with agent: fixes asked of each machine, as they go. */
  readonly machineFixes: MachineFixes;
  /** What each machine made in its checkouts and what its agents used, read for Stats (docs/features/stats.md#commits). */
  readonly activity: ActivityReports;
  /** Finds which machine has the sessions and threads whose link names one this server doesn't have. */
  readonly linkRepair: LinkRepair;
  /**
   * Reads again the jobs of the runs a restart left going on machines (`SailService.recover`'s `reattach`) and
   * ends each run by how its job ended. Resolves once all have ended; never throws.
   */
  reattach(runs: SailRecovery["reattach"]): Promise<void>;
  /**
   * A page of the transcript of a session: on a runner, one that ran on its machine, for the board that asks; on
   * Cortex, read on the connected machine it ran on (`ref.machine`).
   */
  readSessionTranscript(ref: TranscriptRef, offset: number): Promise<TranscriptRead>;
  /**
   * On a runner of a Cortex: how the sessions and T3 Code threads it started for Cortex's tasks are doing, read as its
   * own pollers read them. Cortex keeps their links (ADR 0042), so nothing else brings their status back.
   */
  linkStatus(request: LinkStatusRequest): Promise<LinkStatusReply>;
  /** Starts background discovery/pollers. */
  start(): void;
  stop(): void;
  /** Fills in a task created from an issue URL in the background (see TasksService.create). No-op unless its import is pending. */
  startImport(taskId: string): void;
  /** Queues the imports a restart left pending. Runs whether or not the pollers do. */
  resumeImports(): void;
  /** T3 projects available to import (read-only source: shell API or a temp copy of statev2.sqlite). */
  listT3Projects(): Promise<T3ProjectCandidate[]>;
  importT3Projects(t3ProjectIds: string[]): Promise<Project[]>;
  /** Re-fetches one link's snapshot now (PR via GitHub's API, T3 thread via shell API). */
  refreshLink(linkId: string): Promise<void>;
  /** A PR link was just added: reads it now (when GitHub polling is on) instead of at the next poll. */
  prLinked(linkId: string): void;
  /**
   * A task's panel is open: its PR links are read now when older than 15 s, and polled every 20 s while the panel
   * keeps calling this. Resolves once they are read.
   */
  taskViewed(taskId: string): Promise<void>;
  /** Merges a Review task's GitHub PR, or turns auto-merge on or off, then refreshes its snapshot. */
  mergePr(linkId: string, input: MergePrInput): Promise<void>;
  /**
   * What is at work on the PR link's task (a hand-over, a Sail run, an agent), which the merge dialog warns about
   * before the Merge button merges anyway; null when nothing is (mergeBusy.ts).
   */
  mergeWarning(linkId: string): string | null;
  /**
   * merge_task_pr: merges a task flagged for auto-merge's one open PR into the default branch once the merge gate
   * passes, then moves it to Done. Throws AppError with the reason it won't (see mergeTaskPr.ts). `self` is every id the
   * caller linked itself by, which isn't counted as an agent at work on the task (mergeBusy.ts).
   */
  mergeTaskPr(
    taskId: string,
    input: { method?: MergeMethod | undefined; self?: readonly string[] | undefined },
    actor: string,
  ): Promise<MergeTaskPrResult>;
  /**
   * Sets an epic's delivery. Switching to integration first makes sure its branch (`epic/<n>-<slug>`) is on origin,
   * creating it from origin's default branch and pushing it; a git failure refuses the switch.
   */
  setEpicDelivery(
    epicId: string,
    delivery: EpicDelivery,
    actor: string,
    opts?: {
      /** An existing branch to deliver through; null for the board's own; left out keeps what the epic has. */
      branch?: string | null | undefined;
      /** The owner at a browser asks (TasksService.setDelivery). */
      byUser?: boolean;
    },
  ): Promise<TaskDetail>;
  /**
   * Asks the project's git host, now, that `branch` exists: before it is saved as a target branch, and before work starts
   * from it. Throws VALIDATION when it isn't there, and the host's own failure when it can't say.
   */
  checkTargetBranch(projectId: string, branch: string): Promise<void>;
  /**
   * Changes a project (folderProjects.update), asking for its new target branch first as `checkTargetBranch` does. With
   * another repository the branches are asked of that one, which only a project that names it lets the server read: once
   * it is saved, a new target is set only when it is there, and the note names it and every branch the project's open
   * work goes into already that isn't. Nothing starts from or merges into a branch that isn't there.
   */
  updateProject(projectId: string, input: UpdateProjectInput): Promise<UpdatedProject>;
  /** The branches a target can be picked from, as the project's git host has them now. */
  targetBranches(projectId: string, query: string): Promise<ProjectBranches>;
  /**
   * Models, refs and defaults for starting a T3 Code thread for a task. With `handoffId` the suggested model is that
   * custom hand-off's, for the dialog it opens.
   */
  /** `moveTo`: where the window's strip puts a session that writes code on a started task. */
  t3LaunchOptions(taskId: string, handoffId?: string, moveTo?: string): Promise<T3LaunchOptions>;
  /** Whether a started task can move to `to` (a machine's id, or `here`) for a session that writes code. */
  moveCheck(taskId: string, to: string, kind: "t3" | "session"): Promise<MoveCheck>;
  /**
   * On a cloud board, the machine a task on Any machine would go to if it started now, with why, or why none can take
   * it (fleet.md#any-machine); null for any other task.
   */
  machinePickNow(taskId: string): MachinePick | null;
  /** The same for every Planned task that has one (launchOn.ts). */
  machinePicksNow(): PlannedPicks["picks"];
  /** Why Start planned isn't starting a Planned task flagged for it, or null (sail.md#why-a-task-isnt-starting). */
  whyNotStarting(taskId: string): NotStarting | null;
  /** Saves where the task runs (ADR 0029); with `place`, puts a started task no machine has there at once. */
  chooseRunOn(
    taskId: string,
    runOn: string | null,
    actor: string,
    place?: { approving?: string | undefined },
  ): Promise<TaskDetail>;
  /** T3 Code's providers and models, for choosing each model tier's T3 model in settings. */
  t3ModelCatalog(): Promise<T3ModelCatalog>;
  /**
   * Prepares link input for `links.add`: a bare T3 thread id (or browser URL of this T3) becomes a `t3Thread` ref in
   * the detected environment, after checking the thread exists. Anything else is returned as is. `fromMachine` says
   * the call was passed on by a connected machine (ADR 0042), which alone may say a session is on it.
   */
  resolveLinkInput(input: LinkInput, opts?: { fromMachine?: boolean }): Promise<{ input: LinkInput; warning?: string }>;
  /** Starts a T3 Code thread for a task and links it to the task. */
  startT3Thread(taskId: string, input: StartT3ThreadInput, actor: string): Promise<TaskLink>;
  /** Starts a T3 Code thread for a task without the dialog (see autoLaunchSettings) and links it. */
  launchT3TaskThread(taskId: string, input: TaskThreadInput, actor: string): Promise<TaskThreadLaunch>;
  /**
   * start_task_thread's launch: a T3 Code thread or a CLI session on the task, on the defaults the card's dialogs open
   * on, linked to the task (taskLaunch.ts). The caller has checked the task is approved.
   */
  launchTask(taskId: string, input: TaskLaunchInput, actor: string): Promise<TaskLaunched>;
  /**
   * The machine launchTask would start on now: the one holding the task, else the one it would be handed to. Throws an
   * AppError saying why when none can take it now. On Cortex a task with no machine is refused too; elsewhere it
   * starts where it is (null).
   */
  launchWhere(taskId: string, via: TaskLaunchInput["via"]): { id: string; name: string } | null;
  /** Posts a message into a task's linked T3 Code thread, as if the user had typed it. */
  messageT3Thread(link: ThreadLink, text: string): Promise<void>;
  /** Re-runs T3 discovery + a live-status request and returns the resulting status. */
  testT3(): Promise<T3IntegrationStatus>;
  /** Saves a T3 token, or exchanges a pairing link/code for one, and checks it. */
  connectT3(value: string): Promise<ConnectT3Result>;
  /** What to paste to resume an agent session by hand. */
  resumeCommand(linkId: string, mode: ResumeMode): ResumeCommand;
  /** Opens an agent session in a new terminal (see AgentSessionsIntegration.resume). */
  resumeSession(linkId: string, input: ResumeSessionInput): Promise<ResumeResult>;
  /** What "Open in terminal" runs on this machine, for settings. */
  terminalInfo(): TerminalInfo;
  /** Every provider as detected here (CLI, MCP registration, T3 Code, models scan), for Settings → Providers and the menus. */
  providers(refresh?: boolean, parts?: "all" | "cli"): Promise<ProvidersStatus>;
  /** The models each CLI lists, for the pickers in Settings → Models. */
  agentModels(refresh?: boolean): Promise<AgentModels>;
  /** Each enabled provider's plan limits, for the Stats page; `refresh` reads again (at most once a minute). */
  providerLimits(refresh?: boolean): Promise<ProviderLimitsResponse>;
  /** The sandbox's stand-in for the CLIs' plan limits (/api/demo); null reads the CLIs again. */
  demoProviderLimits(providers: ProviderLimits[] | null): void;
  /**
   * The MCP servers the user set up in a provider's CLI, by the names tool rules use, or null when it can't say: for the
   * warning that a ticket system's or automation's server isn't installed in the provider that runs them.
   * A Rescan (`refresh`) reads them again rather than serving the list kept for a minute.
   */
  userMcpServers(provider: AgentHarness, refresh?: boolean): Promise<string[] | null>;
  /**
   * What the new-session dialog offers for a task (see SessionLaunchIntegration). With `handoffId`, like
   * t3LaunchOptions, the models follow that custom hand-off's model.
   */
  sessionLaunchOptions(taskId: string, handoffId?: string, moveTo?: string): Promise<SessionLaunchOptions>;
  /** Starts a custom hand-off on a task without the dialog (see customHandoff.ts). */
  startCustomHandoff(
    taskId: string,
    handoffId: string,
    input: StartCustomHandoffInput,
    actor: string,
  ): Promise<StartCustomHandoffResult>;
  /** Starts a new CLI session on a task, in tmux on the machine that holds it (or is handed it), and links it. */
  startSession(taskId: string, input: StartSessionInput, actor: string): Promise<StartSessionResult>;
  /** LiteLLM's model prices: what usage pricing reads, the settings status and Refresh now. */
  modelPrices: ModelPriceService;
  /** A T3 thread's token usage from its projection; null when T3 isn't reachable or the board has no token. */
  t3ThreadUsage(threadId: string): Promise<T3ThreadUsage | null>;
  /** The condensed transcript of a Claude Code session linked to a task (see SessionTranscriptReader). Throws AppError when there is none. */
  sessionTranscript(taskId: string, input: Parameters<SessionTranscriptReader["read"]>[1]): Promise<SessionTranscript>;
  /** Answers a settings question with Claude Code headless on a small model, naming the setting to jump to. */
  askSettings(input: AskSettingsInput): Promise<AskSettingsResult>;
  /** Starts a Sail pass now, when the engine runs (pollers on); for Run now, so it doesn't wait for the tick. */
  sailPass(): void;
  /** A Sail pass, pollers on or not, until it and what it started are done. Only tests wait for one. */
  sailSettled(): Promise<void>;
  /** Where each automation's work without a task runs, per project; empty but on a cloud server (ADR 0032). */
  sailPlaces(): SailPlace[];
  /** The same for one of them; null but on a cloud server. */
  sailPlace(work: SailWork): SailPlace | null;
  /**
   * Fetches an image's file from a cloud server's bucket when it isn't on disk; does nothing anywhere else. Before
   * anything that reads the file, such as the page that shows it.
   */
  bringImage(id: string): Promise<void>;
  /** How a cloud server's copies of this board in its bucket are doing; null without a bucket. */
  bucketStatus(): BucketStatus | null;
}
