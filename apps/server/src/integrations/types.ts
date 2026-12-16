import type { ModelPriceService } from "./modelPrices.ts";
import type { GithubApp } from "./githubApp.ts";
import type { T3ThreadUsage } from "./t3Usage.ts";
import type {
  AgentHarness,
  AgentModels,
  LinkStatusReply,
  LinkStatusRequest,
  ProviderLimits,
  ProviderLimitsResponse,
  AskSettingsInput,
  AskSettingsResult,
  BackupCommit,
  BackupDiff,
  BackupMachine,
  BackupSource,
  BackupRemoteCheck,
  BackupSetupInfo,
  BackupStatus,
  CloudBackups,
  DeployKey,
  DeployKeyCheck,
  EpicDelivery,
  ConnectT3Result,
  CreateBackupRepoResult,
  GitHostStatus,
  LinkInput,
  MergeMethod,
  MergePrInput,
  Project,
  ProvidersStatus,
  RepairT3AntigravityLinkInput,
  T3AntigravityBrokenLink,
  ResumeCommand,
  ResumeMode,
  ResumeResult,
  ResumeSessionInput,
  RestoreBoardInput,
  RestoreBoardResult,
  ImportTasksInput,
  ImportTasksResult,
  MachineTasks,
  RestoreTasksInput,
  RestoreTasksResult,
  SessionLaunchOptions,
  StartCustomHandoffInput,
  StartCustomHandoffResult,
  StartPlanningSessionInput,
  StartPlanningThreadInput,
  StartSessionInput,
  StartSessionResult,
  StartT3ThreadInput,
  SailPlace,
  SailWork,
  T3IntegrationStatus,
  T3LaunchOptions,
  T3ModelCatalog,
  T3ProjectCandidate,
  T3ThreadRef,
  TaskDetail,
  TaskLink,
  TerminalInfo,
  MachinePick,
  MoveCheck,
  StoppedWork,
} from "@repo/contracts";
import type { DigestStart } from "../sail/digest.ts";
import type { SailRecovery } from "../services/sail.ts";
import type { RunToolsContext } from "../mcp/runTools.ts";
import type { Boards } from "../boards/types.ts";
import type { LocalBoards } from "../runner/localBoards.ts";
import type { PrAgentHints } from "./gitHost.ts";
import type { FleetIntegration } from "./fleet/index.ts";
import type { BridgeChannel } from "./fleet/bridgeChannel.ts";
import type { FolderRules } from "./fleet/projectFolders.ts";
import type { Checkouts } from "./fleet/checkouts.ts";
import type { MachineJobs } from "./fleet/jobs.ts";
import type { LoginDetector } from "./fleet/logins.ts";
import type { MachineFixes } from "./fleet/fixes.ts";
import type { MachineProjects } from "./fleet/projects.ts";
import type { ProjectChecks } from "./fleet/projectChecks.ts";
import type { ReadinessDetector } from "./fleet/readiness.ts";
import type { RunnerT3Projects } from "./fleet/t3Projects.ts";
import type { RemoteWork } from "./fleet/remoteWork.ts";
import type { RunnerWork } from "./fleet/runnerWork.ts";
import type { SailSync } from "./fleet/sailSync.ts";
import type { RunnerInteractive } from "./fleet/runnerInteractive.ts";
import type { RunnerRelease } from "./fleet/runnerRelease.ts";
import type { TakeOver } from "./fleet/handoverFork.ts";
import type { TaskStopper } from "./stopTask.ts";
import type { HeldFreshness } from "./fleet/freshness.ts";
import type { FleetSync } from "./fleet/sync.ts";
import type { SelfUpdater } from "./fleet/selfUpdate.ts";
import type { MergeTaskPrResult } from "./mergeTaskPr.ts";
import type { SessionTranscript, TranscriptRead } from "./sessionTranscript.ts";
import type { TaskThreadInput, TaskThreadLaunch, ThreadLink } from "./t3.ts";

/** What a runner asks of the server that runs beside it in the machine's background service, with every board on it. */
export interface LocalBoard {
  instanceIds: readonly string[];
  /** Runs going here that a restart of the service would cut short. */
  workInFlight(): number;
  /** Why an agent on this machine couldn't reach the runner's tasks through that board's MCP; null when it can. */
  agentMcp(): Promise<string | null>;
  /** Its boards, which the runner reports to the server it works for (ADR 0038). */
  boards: Boards | null;
}

/** A runner's own state, for the machine API (docs/features/fleet.md#status-and-logins). */
export interface RunnerHost {
  /** The board the machine's background service runs beside this runner; null when there is none now. */
  localBoard(): LocalBoard | null;
  /** Tells the runner of it, when a service runs both (service/supervisor.ts). */
  besideBoard(board: () => LocalBoard | null): void;
  /**
   * The boards on this computer: of the board server in this process, or of the desktop app's in its own. Null while none
   * runs (ADR 0038).
   */
  localBoards(): Promise<LocalBoards | null>;
  logins: LoginDetector;
  /** What a CLI session here would find: tmux and each CLI in use on a login shell's PATH, and the OS. */
  readiness: ReadinessDetector;
  updater: SelfUpdater;
  /** How this runner asks its board something: carried back on the board's own polls. */
  bridge: BridgeChannel;
  /** A hosted runner's own clones of the board's projects (a normal runner's are folders the user chose). */
  checkouts: Checkouts;
  /** How a folder the user names here is checked before it becomes a project's checkout (ADR 0019). */
  folders: FolderRules;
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
  /** Registers how the server is stopped so its service starts it again, after an update. */
  onRestart(restart: () => void): void;
  /** Threads in this machine's T3 Code and the folders of CLI sessions, for tasks it holds. */
  interactive: RunnerInteractive;
  /** Each project's checkout as a project in this machine's T3 Code: matched, or added when the user asks. */
  t3Projects: RunnerT3Projects;
  /** Gives a held task back to the board, refusing while it is busy here and cleaning up its worktrees when asked. */
  release: RunnerRelease;
  /** Starts another machine's task on a fresh branch here (fleet.md#handover-branches). */
  takeOver: TakeOver;
  /** Stops what works on a task on this computer. */
  stopper: TaskStopper;
}

/** Optional external integrations (git hosts such as GitHub via gh, T3 Code). Every method degrades gracefully. */
export interface Integrations {
  /** What a runner beside this board asks of it. */
  asLocalBoard(): Pick<LocalBoard, "workInFlight" | "agentMcp">;
  t3Status(): T3IntegrationStatus;
  /** Each git host kind's CLI and sign-in, as last read. */
  gitHostStatuses(): GitHostStatus[];
  /** A cloud server's GitHub App (ADR 0034), which its GitHub calls go through; null in any other role. */
  githubApp: GithubApp | null;
  /** Whether an unfinished PR on the host keeps a Review task from Done (see GitHost.holdsTasks). */
  prHostHoldsTasks(host: string): boolean;
  /** The commands an agent fixing the PR runs, in its host's CLI (GitHost.agentHints). */
  prAgentHints(pr: { host: string; repo: string; number: number }): PrAgentHints;
  /** Board-served run tools: the live run tokens and the git host their tools read (`/mcp/run`). */
  readonly runTools: RunToolsContext;
  /** The machines this board is connected to: installing, pairing, their links and updates. */
  readonly fleet: FleetIntegration;
  /** What this server answers a board with when it is a runner. */
  readonly runnerHost: RunnerHost;
  /** A board's hand-overs, replay and edit queue for the tasks its machines hold. */
  readonly fleetSync: FleetSync;
  /**
   * Stops what works on a task, wherever that is (fleet.md#stopping-a-running-task): on the machine holding it, else on
   * this computer. The task itself stays as it is. Answers what was stopped and what wasn't, as short phrases.
   */
  stopTask(taskId: string, reason: string): Promise<StoppedWork>;
  /** Whether the board's copy of each machine's held tasks is current after a wake (machines/freshness.ts). */
  readonly heldFreshness: HeldFreshness;
  /** The board's Sail sent to the machines that run their own, and what each has of it. */
  readonly sailSync: SailSync;
  /** A board's work on its machines: runs, commands and transcripts for the tasks they hold. */
  readonly remoteWork: RemoteWork;
  /** Each project's folder on a board's machines: what they report, checking a folder, setting one up (ADR 0019). */
  readonly machineProjects: MachineProjects;
  /** Each project's checklist: an agent proposing it, the board running it on each machine (docs/features/fleet.md#a-projects-checklist). */
  readonly projectChecks: ProjectChecks;
  /** The card's Fix and Fix with agent: fixes asked of each machine, as they go. */
  readonly machineFixes: MachineFixes;
  /**
   * Reads again the jobs of the runs a restart left going on machines (`SailService.recover`'s `reattach`) and
   * ends each run by how its job ended. Resolves once all have ended; never throws.
   */
  reattach(runs: SailRecovery["reattach"]): Promise<void>;
  /** A page of the transcript of a session on this machine, for the board a runner serves. */
  readSessionTranscript(ref: { sessionId: string; cwd: string }, offset: number): Promise<TranscriptRead>;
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
  setEpicDelivery(epicId: string, delivery: EpicDelivery, actor: string): Promise<TaskDetail>;
  /**
   * Models, refs and defaults for starting a T3 Code thread for a task. With `handoffId` the suggested model is that
   * custom hand-off's, for the dialog it opens.
   */
  /** `moveTo`: where the window's strip puts a session that writes code on a started task (#234). */
  t3LaunchOptions(taskId: string, handoffId?: string, moveTo?: string): Promise<T3LaunchOptions>;
  /** Whether a started task can move to `to` (a machine's id, or `here`) for a session that writes code (#234). */
  moveCheck(taskId: string, to: string, kind: "t3" | "session"): Promise<MoveCheck>;
  /**
   * On a cloud board, the machine a task on Any machine would go to if it started now, with why, or why none can take
   * it (fleet.md#any-machine); null for any other task.
   */
  machinePickNow(taskId: string): MachinePick | null;
  /** Saves where the task runs and hands it to that machine at once: the task panel's pick (ADR 0023). */
  chooseRunOn(taskId: string, runOn: string | null, actor: string): Promise<TaskDetail>;
  /** The same for a thread about a whole project, such as Suggest epics. */
  t3ProjectLaunchOptions(projectId: string): Promise<T3LaunchOptions>;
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
  /** Starts a T3 Code thread about a whole project; nothing is linked, so it returns the thread. */
  startT3ProjectThread(projectId: string, input: StartT3ThreadInput, title: string): Promise<T3ThreadRef>;
  /** Starts a T3 Code thread that plans several of a project's tasks, and links it to each of them. */
  startT3PlanningThread(projectId: string, input: StartPlanningThreadInput, actor: string): Promise<TaskLink[]>;
  /** Starts a T3 Code thread for a task without the dialog (see autoLaunchSettings) and links it. */
  launchT3TaskThread(taskId: string, input: TaskThreadInput, actor: string): Promise<TaskThreadLaunch>;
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
  /** Every provider as detected here (CLI, MCP registration, T3 Code, models scan), for Settings → Agents → Providers and the menus. */
  providers(refresh?: boolean, parts?: "all" | "cli"): Promise<ProvidersStatus>;
  /** Deletes the stray file blocking one link in a T3 Code Antigravity profile; the broken links left. */
  repairT3AntigravityLink(input: RepairT3AntigravityLinkInput): T3AntigravityBrokenLink[];
  /** The models each CLI lists, for the pickers in Settings → Agents → Models. */
  agentModels(refresh?: boolean): Promise<AgentModels>;
  /** Each enabled provider's plan limits, for the Stats page; `refresh` reads again (at most once a minute). */
  providerLimits(refresh?: boolean): Promise<ProviderLimitsResponse>;
  /** The sandbox's stand-in for the CLIs' plan limits (/api/demo); null reads the CLIs again. */
  demoProviderLimits(providers: ProviderLimits[] | null): void;
  /**
   * The MCP servers the user set up in a provider's CLI, by the names tool rules use, or null when it can't say: for the
   * warning that a ticket system's or automation's server isn't installed in the provider that runs them.
   */
  userMcpServers(provider: AgentHarness): Promise<string[] | null>;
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
  /** Starts a new Claude Code or Copilot CLI session on a task in a terminal and links it. */
  startSession(taskId: string, input: StartSessionInput, actor: string): Promise<StartSessionResult>;
  /** Starts a session that plans several of a project's tasks, in its checkout, and links it to each of them. */
  startPlanningSession(projectId: string, input: StartPlanningSessionInput, actor: string): Promise<StartSessionResult>;
  /** LiteLLM's model prices: what usage pricing reads, the settings status and Refresh now. */
  modelPrices: ModelPriceService;
  /** A T3 thread's token usage from its projection; null when T3 isn't reachable or the board has no token. */
  t3ThreadUsage(threadId: string): Promise<T3ThreadUsage | null>;
  /** The condensed transcript of a Claude Code session linked to a task (see SessionTranscriptReader). Throws AppError when there is none. */
  sessionTranscript(
    taskId: string,
    input: { session?: string | undefined; offset?: number | undefined },
  ): Promise<SessionTranscript>;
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
  /** Makes a digest of what changed now; a summarised one is written in the background (see DigestGenerator). */
  generateDigest(): Promise<DigestStart>;
  /** Resolves when no digest is being written. */
  digestsIdle(): Promise<void>;
  /**
   * Fetches an image's file from a cloud server's bucket when it isn't on disk; does nothing anywhere else. Before
   * anything that reads the file, such as the page that shows it.
   */
  bringImage(id: string): Promise<void>;
  /** The last scheduled or manual git backup. */
  backupStatus(): BackupStatus;
  /** Backs the board up to its git repo now; failures land in the returned status. */
  runBackup(): Promise<BackupStatus>;
  /** The machine folders in the backup repo, as of its last pull. */
  backupMachines(): Promise<BackupMachine[]>;
  /** The latest backup commits that touched a machine's folder (this machine's by default). */
  backupHistory(machine?: string): Promise<BackupCommit[]>;
  /** The tasks in the backup at a commit that the board lacks or has with other contents. */
  backupDiff(source: BackupSource): Promise<BackupDiff>;
  /** Puts tasks from the backup at a commit back on the board. */
  restoreBackupTasks(input: RestoreTasksInput, actor: string): Promise<RestoreTasksResult>;
  /** Replaces the whole board with the backup at a commit (publishes board.reset). */
  restoreBackupBoard(input: RestoreBoardInput): Promise<RestoreBoardResult>;
  /** Another machine's latest backup, offered for moving or copying its tasks here. */
  backupMachineTasks(machine: string): Promise<MachineTasks>;
  /** Moves or copies tasks from another machine's latest backup onto this board. */
  importBackupTasks(input: ImportTasksInput, actor: string): Promise<ImportTasksResult>;
  /** What the backup setup dialog starts from: gh's sign-in, the default folder and the current setup. */
  backupSetupInfo(): Promise<BackupSetupInfo>;
  /** Creates a private GitHub repo for backups with gh. Throws CONFLICT when the account has one of that name. */
  createBackupRepo(name: string): Promise<CreateBackupRepoResult>;
  /** Whether this machine's git can read a remote, and the machine folders already in it. */
  checkBackupRemote(remote: string): Promise<BackupRemoteCheck>;
  /** How a cloud server's copies in its bucket and its GitHub backup are doing. The rest throw VALIDATION at home too. */
  cloudBackups(): CloudBackups;
  /** Makes a deploy key for a repository, or gives the one that waits to be used there. */
  backupDeployKey(repository: string): DeployKey;
  /** Whether the key made last can push to its repository. */
  checkBackupDeployKey(): Promise<DeployKeyCheck>;
  /** Backs up with that key from now on, starting with one backup; failures of it land in the returned status. */
  connectCloudBackup(machineName: string): Promise<BackupStatus>;
  /** Stops the GitHub backup and forgets its key. */
  disconnectCloudBackup(): Promise<void>;
}
