import { dirname, join } from "node:path";
import { createUsageSweep } from "./usage/usageSweep.ts";
import { createLoopMonitor } from "./loopMonitor.ts";
import { withMovedT3Branches } from "./agents/sessionLaunch.ts";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { listUserMcpServers } from "./agents/userMcp.ts";
import {
  AgentHarness,
  SAIL_ACTIVE_STATUSES,
  type StoppedWork,
  StartCheckReply,
  type StartCheckParams,
  TaskLinksReply,
  harnessCliSetting,
  providerActive,
  taskLabel,
  epicBranchName,
  repositoryAt,
  type SailRun,
  type SailLimitsOverride,
  type StartSessionInput,
  type Project,
  type T3ThreadRef,
  sessionWritesCode,
  isFollowUpThread,
  leftBehind,
  type T3LaunchOptions,
  type TaskLink,
  remoteRepo,
  tmuxAttachCommand,
  type TaskSummary,
  type LinkStatusReply,
} from "@repo/contracts";
import { joinAddressOf } from "../http/addresses.ts";
import { createWorktreeCleanup } from "../sail/cleanup.ts";
import { ensureEpicBranch } from "../sail/epicBranch.ts";
import { createSailEngine } from "../sail/engine.ts";
import { createSailRunner } from "../sail/actions.ts";
import type { Automation, Runner } from "../sail/types.ts";
import type { RunShell } from "./shellCommand.ts";
import type { RunScript } from "./scriptRunner.ts";
import type { EventBus } from "../bus.ts";
import { boardLabel } from "../boards/label.ts";
import type { BoardScope } from "../boards/types.ts";
import type { ServerMoveTiming } from "../serverMoves/sender.ts";
import { boardMcpUrl, boardUrlOf, type Config } from "../config.ts";
import type { SignInProvider } from "./signIn/types.ts";
import type { Services } from "../services/types.ts";
import { createAgentModels, type AgentModelProbes } from "./agents/agentModels.ts";
import { createAgentSessionsIntegration, type ProcessProbe, sessionKey } from "./agents/agentSessions.ts";
import { createRepoGate, type RepoGate } from "../sail/repoGate.ts";
import { createBackupIntegration, defaultRunGit, type RunGit } from "./backup/backup.ts";
import type { RunGh } from "./git/gh.ts";
import { createTaskStopper } from "./agents/stopTask.ts";
import { createBackupKeys, createCloudBackup, type CloudBackup } from "./backup/cloudBackup.ts";
import { createBucketIntegration } from "./bucket/index.ts";
import { createBucketStore } from "./bucket/s3.ts";
import { toAppError } from "./git/gitHost.ts";
import { createGitHosts, gitHostActions, gitHostIssues, type GitHostActions } from "./git/gitHosts.ts";
import { createGithubApp, githubAppLogin, githubRepositories } from "./git/githubApp.ts";
import { createGithubHost } from "./git/githubHost.ts";
import { createRepoUrls } from "./git/gitRemote.ts";
import { createRunTokens } from "../mcp/runTokens.ts";
import { RUN_TOOLS_PATH, type RunHost, type RunToolsContext } from "../mcp/runTools.ts";
import { mergeBusy } from "./git/mergeBusy.ts";
import { createPrMerges } from "./git/prMerge.ts";
import { createPrPoller } from "./git/prPoller.ts";
import { messageOf } from "./util.ts";
import { mergeTaskPr } from "./git/mergeTaskPr.ts";
import type { HeadlessDriver, RunAgent } from "./agents/headlessAgent.ts";
import { createHeadlessExecutor, type HeadlessExecutor } from "./agents/headlessExecutor.ts";
import type { ClaudeMcpListing } from "./agents/headlessImport.ts";
import { createHeadlessReviewer, type RunHeadless } from "./agents/headlessReview.ts";
import { createIssueImporter } from "./issueImport.ts";
import { createTaskLauncher } from "./agents/taskLaunch.ts";
import type { MachineRecord } from "../db/repos/fleet.ts";
import { createFleetClient, readDescriptor } from "../fleet/cortex/fleetClient.ts";
import type { RunnerScope } from "../fleet/runner/types.ts";
import { createSeenAgents } from "../fleet/runner/share.ts";
import { createBridgeChannel } from "../fleet/runner/bridgeChannel.ts";
import { createCarriedLinker } from "../fleet/runner/carriedLinks.ts";
import { createCheckouts, type CloneRepo } from "../fleet/runner/checkouts.ts";
import { createMachineContact } from "../fleet/cortex/contact.ts";
import { createMachineConnections } from "../fleet/cortex/connections.ts";
import { createFleetIntegration, type FleetIntegration } from "../fleet/cortex/index.ts";
import { ALWAYS_SETTLED, createHeldFreshness } from "../fleet/cortex/freshness.ts";
import { createFleetSync } from "../fleet/cortex/sync.ts";
import { createSailSync } from "../fleet/cortex/sailSync.ts";
import { createRunnerRelease } from "../fleet/runner/runnerRelease.ts";
import { pickFor } from "../fleet/cortex/picking.ts";
import { canTakeNow, handOverFirst, waitAfterFailure } from "../fleet/cortex/startOn.ts";
import { namedWorkMachine, sailPlace, sailPlaces, taskWorkMachine, workMachine } from "../fleet/cortex/workWait.ts";
import { createLaunchHandOver, noLaunchHandOver, type LaunchHandOver } from "../fleet/cortex/launchOn.ts";
import { createMachineJobs } from "../fleet/runner/jobs.ts";
import { createReattacher } from "../fleet/cortex/reattach.ts";
import { createMachineFixes } from "../fleet/cortex/fixes.ts";
import { createMachineProjects } from "../fleet/cortex/projects.ts";
import { createProjectChecks } from "../fleet/cortex/projectChecks.ts";
import { createChecklistGenerator } from "./projectChecklist.ts";
import { createRemoteWork } from "../fleet/cortex/remoteWork.ts";
import { createMachineProviders, type MachineProvidersIntegration } from "../fleet/cortex/machineProviders.ts";
import { createRunnerInteractive } from "../fleet/runner/runnerInteractive.ts";
import { runProcess, type RunProcess } from "../fleet/runner/detachedSessions.ts";
import { withMachineThreads } from "../fleet/cortex/remoteT3.ts";
import {
  agentMcpBlocker,
  createMachineRunner,
  createRunnerWork,
  createT3Blocker,
  isOwnThread,
} from "../fleet/runner/runnerWork.ts";
import { activityReadOperation } from "../fleet/runner/activityOperation.ts";
import { createActivityReports } from "../fleet/cortex/activityReports.ts";
import { fixOperations } from "../fleet/runner/fixOperations.ts";
import { machineOperations, type MachineOperation } from "../fleet/runner/operations.ts";
import type { FolderRules } from "../fleet/runner/projectFolders.ts";
import { cloudPlacement, runnerPlacement } from "../sail/placement.ts";
import { runScript } from "./scriptRunner.ts";
import { runShellCommand } from "./shellCommand.ts";
import { createLoginDetector, type LoginProbes } from "../fleet/runner/logins.ts";
import { createLoginPath, createReadinessDetector, type ReadinessProbes } from "../fleet/runner/readiness.ts";
import { createSelfUpdater, type SelfUpdateDeps } from "../fleet/runner/selfUpdate.ts";
import type { OutwardDeps } from "../fleet/runner/outward.ts";
import { createRouteOpener } from "../fleet/cortex/tunnel.ts";
import { createModelPriceService } from "./usage/modelPrices.ts";
import { createProviderLimits, defaultProviderLimitProbes, type ProviderLimitProbes } from "./agents/providerLimits.ts";
import { createProviders, type ProviderProbes } from "./agents/providers.ts";
import { t3LinksReadinessItem } from "./t3/t3AntigravityLinks.ts";
import { createReviewFallbacks } from "./reviewFallbacks.ts";
import { createBaseMergeChecks } from "../fleet/cortex/baseMergeChecks.ts";
import { baseMergeCheckOperation } from "../fleet/runner/baseMergeOperation.ts";
import { reviewTaskOperation } from "../fleet/runner/reviewOperation.ts";
import { reviewOnMachine } from "../fleet/cortex/reviewOnMachine.ts";
import { projectChecklistOperation } from "../fleet/runner/checklistOperation.ts";
import { importOperations } from "../fleet/runner/importOperations.ts";
import { pickImportMachine } from "../fleet/cortex/importMachine.ts";
import { settingsAskOperation } from "../fleet/runner/settingsAskOperation.ts";
import { skillOperations } from "../fleet/runner/skillOperations.ts";
import { folderOperations } from "../fleet/runner/folderOperations.ts";
import { createSkillSyncs } from "../fleet/cortex/skillSyncs.ts";
import { createCustomHandoffLauncher } from "./agents/customHandoff.ts";
import { createSessionLaunch } from "./agents/sessionLaunch.ts";
import { createSessionTranscriptReader } from "./agents/sessionTranscript.ts";
import { createSettingsAsker } from "./settingsAsk.ts";
import { createT3Integration, type FetchFn, type T3ShellProject, type ThreadLink } from "./t3/t3.ts";
import { createRunnerT3Projects } from "../fleet/runner/t3Projects.ts";
import type { OpenSocket } from "./t3/t3Rpc.ts";
import { systemTerminalHost, type SpawnTerminal, type TerminalHost } from "./terminal.ts";
import { inTheCloud } from "./cortex.ts";
import type { Integrations, RunnerHost } from "./types.ts";
import type { Logger } from "./util.ts";
import { AppError } from "../errors.ts";
import { isOwner } from "../services/requester.ts";

/** After start, so the CLI checks don't compete with the board coming up. */
const WARM_PROVIDERS_AFTER_MS = 5_000;

export interface IntegrationDeps {
  config: Pick<
    Config,
    | "dbPath"
    | "t3Home"
    | "pollers"
    | "sessionDirs"
    | "userHome"
    | "worktreesDir"
    | "attachmentsDir"
    | "port"
    | "webPort"
    | "role"
  > &
    Partial<
      Pick<
        Config,
        | "token"
        | "webDist"
        | "releaseUrl"
        | "insideCortex"
        | "signIn"
        | "bind"
        | "bucket"
        | "basePath"
        | "pagePath"
        | "boardRef"
      >
    > & {
      /** `<data dir>/repos`: where a runner clones the board's projects. */
      reposDir: string;
      /** This board's id (instance.ts), which owns its folder in the backup repo. */
      instanceId: string;
      /** Where the backup setup offers to keep the backup clone: `<data dir>/backup`. */
      backupDefaultDir: string;
      /** `<data dir>/model-prices.json`; null keeps the fetched price list in memory only (an in-memory board). */
      modelPricesPath: string | null;
    };
  bus: EventBus;
  /** Late-bound: services are created after integrations (they read t3Status). */
  services: () => Services;
  /** The board's view of the server it shares with others; none for a runner, or a test of one board. */
  server?: Pick<
    BoardScope,
    | "boardId"
    | "priceList"
    | "name"
    | "boards"
    | "defaultMachineName"
    | "otherBackupRemote"
    | "readOnly"
    | "listCopyProblem"
  > &
    Partial<Pick<BoardScope, "machines">>;
  /** A store's view of the runner it is in (fleet/runner/stores.ts); none for a board. */
  runner?: RunnerScope;
}

/** Test seams: replace process spawning and network access. */
export interface IntegrationOverrides {
  /** The plain folders Sail's runs work in, shared by every board's store on one runner (fleet/runner/stores.ts). */
  plainFolders?: Set<string>;
  /** The machine's one fetch gate, shared the same way: two boards' runs in one checkout fetch in turn. */
  repoGate?: RepoGate;
  runGh?: RunGh;
  /** What a runner starts a session for a cloud board with: `sh`, tmux and `systemd-run`, and the platform it says. */
  detachedSessions?: { platform?: NodeJS.Platform; run?: RunProcess };
  fetch?: FetchFn;
  /** GitHub's GraphQL API; separate from `fetch`, which reaches T3 Code. */
  githubFetch?: FetchFn;
  /** Fetches LiteLLM's price list. The real `fetch` is passed here and nowhere else; tests pass a fake. */
  modelPricesFetch?: FetchFn;
  /** Reaches the bucket of a cloud server, which is there only when the config names one. */
  bucketFetch?: typeof fetch;
  /** Asks GitHub whether a cloud server's backup repository is public. */
  backupFetch?: typeof fetch;
  /** Reaches the other Cortex of a move of the whole server (ADR 0043). */
  moveFetch?: typeof fetch;
  /** Tests: a move of the whole server's tries and checks, spaced out over seconds on a real one. */
  serverMoveTiming?: ServerMoveTiming;
  /** A Cortex's own runner, which tests have none of otherwise. */
  cortexOwnRunner?: () => string | null;
  /** The id of the credential that runner connects with: `self` follows it, not the instance id (M1). */
  cortexOwnRunnerDevice?: () => string | null;
  /** What a runner says it is called on the owner's tailnet, for a server move to it (ADR 0043); none in tests. */
  tailnetName?: () => Promise<string | null>;
  /** Tests: stops a move of a project between boards at a point, as if the server died there (ADR 0040). */
  projectMoveCrash?: (point: "started" | "images" | "loaded" | "removed") => void;
  /** Tests: how long Sail waits after a change for more before it passes over the board (1s). */
  sailDebounceMs?: number;
  /** Tests: how long a project move waits for machines to say they stopped work on tasks they lost. */
  projectMoveSettleMs?: number;
  /** Tests: stops a bring of old boards after its `n`th board is listed, as if the server died there. */
  bringCrash?: (n: number) => void;
  /** The ssh a cloud server's backup signs in with: a command, as git runs it. */
  backupSsh?: string;
  openSocket?: OpenSocket;
  runHeadless?: RunHeadless;
  listMcpServers?: (cli: string | null, cwd: string) => Promise<string[] | ClaudeMcpListing>;
  /** The MCP servers in a provider's CLI, for a ticket import (listUserMcpServers); null when it can't say. */
  listUserMcpServers?: (provider: AgentHarness, cli: string | null, cwd?: string) => Promise<string[] | null>;
  /** Git for reading project folders: session launch, and the stats' commits (read by the services, see createContext). */
  runGit?: RunGit;
  /** The git the backup runs in its own clone, where that differs from `runGit` (the cortex role, cortex.ts). */
  backupGit?: RunGit;
  /** What provider detection runs: the CLIs and the MCP config files. */
  providerProbes?: Partial<ProviderProbes>;
  agentModelProbes?: Partial<AgentModelProbes>;
  /** What reading the providers' plan limits runs: the CLIs. */
  providerLimitProbes?: Partial<ProviderLimitProbes>;
  /** Process checks for agent sessions' status. */
  processProbe?: ProcessProbe;
  /** The machine "Open in terminal" runs on, and how it starts a terminal. */
  terminalHost?: () => TerminalHost;
  spawnTerminal?: SpawnTerminal;
  /** What run tools read instead of the git host (its CI too, when the fake has it). */
  gitHost?: RunHost;
  /** Carries out Sail's agent actions; replaces the T3 and headless runners entirely. */
  sailRunner?: Runner;
  /** What Sail's automations read and post instead of the git hosts. */
  sailGitHosts?: GitHostActions;
  /** Git for Sail's worktrees (the runner and their cleanup). */
  sailGit?: RunGit;
  /** Runs one headless Sail agent (`claude -p`) to the end. */
  runAgent?: RunAgent;
  /** Replaces the shared headless executor used by every headless call site (tests). */
  headlessExecutor?: HeadlessExecutor;
  /** Overrides which driver handles a harness in the shared headless executor (tests). */
  driverFor?: (harness: AgentHarness) => HeadlessDriver;
  /** Replaces the Sail catalogue (read by the services, see createContext). */
  automations?: readonly Automation[];
  /** Runs custom automations' shell commands (read by the services, see createContext). */
  runShell?: RunShell;
  /** Runs custom automations' scripts (read by the services, see createContext). */
  runScript?: RunScript;
  /** The clock for notifications (retention, quiet hours; read by the services, see createContext). */
  now?: () => Date;
  /** Machines that connect. */
  fleet?: {
    /** How long a machine may be quiet before it counts as disconnected, and how often that is looked at. */
    contact?: { disconnectAfterMs?: number; lookEveryMs?: number };
    /** The first wait before a machine that didn't answer is asked again, which doubles from there (2s). */
    retryMs?: number;
    /** How long one read of a machine's log is held open while it has nothing to say (8s). */
    pollWaitMs?: number;
  };
  /** A runner's own checks and update: the programs it probes for logins, and what an update downloads and runs. */
  runnerHost?: {
    logins?: Partial<LoginProbes>;
    readiness?: Partial<ReadinessProbes>;
    update?: Partial<SelfUpdateDeps>;
    clone?: CloneRepo;
    /** The timing of the connection it opens to its board (server.ts). */
    outward?: Pick<OutwardDeps, "fileCheckMs" | "pingEveryMs" | "heartbeatEveryMs" | "retryDelay">;
    /** The operations task-less jobs may name, instead of machineOperations'. */
    operations?: readonly MachineOperation[];
    /** The folder machine-wide operations run in, instead of the user's home. */
    home?: () => string;
  };
  /** The repository a folder's `origin` names, read on the spot (read by the services, see createContext). */
  readRemote?: (workspaceRoot: string) => { remote: string; remoteUrl: string } | null;
  /** A cloud server's sign-in service (read by the app, see createContext). */
  signInProvider?: SignInProvider;
  log?: Logger;
  /** Where startServer sweeps the folders dead processes' ACP runs left behind: the temp folder unless set; null skips it. */
  acpTempDir?: string | null;
}

/** How long a stop waits for Cortex to say a carried task's links before it goes by what it has. */
const CURRENT_LINKS_WITHIN_MS = 10_000;

/** Builds the git hosts and T3 Code integrations, the review watchdog, backup and Sail. */
export function createIntegrations(deps: IntegrationDeps, overrides: IntegrationOverrides = {}): Integrations {
  // Cortex reaches GitHub through its own app, shared by every board on it; a runner through gh (ADR 0034).
  const githubApp =
    deps.config.role === "cortex"
      ? createGithubApp({
          secrets: {
            get: (name) => deps.services().serverSecrets.get(name),
            set: (name, value) => deps.services().serverSecrets.set(name, value),
            remove: (name) => deps.services().serverSecrets.remove(name),
          },
          repositories: () => githubRepositories(deps.services().projects.list({ includeArchived: true })),
          ...(overrides.githubFetch ? { fetch: overrides.githubFetch } : {}),
        })
      : null;
  const github = createGithubHost({
    ...(overrides.runGh ? { runGh: overrides.runGh } : {}),
    ...(overrides.githubFetch ? { fetch: overrides.githubFetch } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
    ...(githubApp ? { login: githubAppLogin(githubApp) } : {}),
  });
  const hosts = createGitHosts([github]);
  const poller = createPrPoller({
    services: deps.services,
    hosts,
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const merges = createPrMerges({
    hosts,
    tasks: () => deps.services().tasks,
    links: () => deps.services().links,
    claims: () => deps.services().mergeClaims,
    refresh: (link, opts) => poller.reread(link, opts),
  });
  const runTools: RunToolsContext = {
    tokens: createRunTokens(),
    gitHost: overrides.gitHost ? () => overrides.gitHost! : (host) => hosts.forHost(host),
  };
  // Built once and handed to every headless caller: runner, board reviewer, issue import, Ask and checklists.
  const headless =
    overrides.headlessExecutor ??
    createHeadlessExecutor({
      ...(overrides.runAgent ? { runAgent: overrides.runAgent } : {}),
      userHome: deps.config.userHome,
      boardMcp: () => ({ url: boardMcpUrl(deps.config), token: deps.config.token ?? null }),
      runTools: {
        mint: (runId, scope, ttlMs) => {
          const { token, revoke } = runTools.tokens.mint(runId, scope, ttlMs);
          return {
            url: `http://127.0.0.1:${deps.config.port}${deps.config.basePath ?? ""}${RUN_TOOLS_PATH}`,
            token,
            revoke,
          };
        },
      },
      ...(overrides.driverFor ? { driverFor: overrides.driverFor } : {}),
      ...(overrides.log ? { log: overrides.log } : {}),
    });
  const isRunner = deps.config.role === "runner";
  const isCortex = deps.config.role === "cortex";
  /** This server as a link made on it names it, on a runner. */
  const thisMachine = () => ({ id: deps.config.instanceId, name: deps.services().settings.get().machineName });
  // What this board starts on this computer reaches every board of the server over `/mcp`, so it is told which is its own.
  const ownBoardRef = () => deps.config.boardRef?.() ?? null;
  // This computer's own T3 Code. On Cortex it is kept on purpose, with its discovery, boardRef and withBoardNote, for
  // a T3 client Cortex may ship later to manage sessions from the browser. Today Sail's nudges reach it for a thread
  // link that names no machine (one brought from an old board), and a T3 run on a task no machine holds.
  const ownT3 = createT3Integration({
    t3Home: deps.config.t3Home,
    bus: deps.bus,
    services: deps.services,
    boardRef: ownBoardRef,
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    ...(overrides.openSocket ? { openSocket: overrides.openSocket } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
    ...(isRunner ? { always: true, machine: thisMachine } : {}),
    ...(isRunner
      ? {
          // Built with the runner host below; only called once a launch is under way.
          findProject: (project: Project, projects: readonly T3ShellProject[]) =>
            runnerHost.t3Projects.findForLaunch(project, projects),
          missingProject: (project: Project) => runnerHost.t3Projects.missingSentence(project),
        }
      : {}),
  });
  // On Cortex, the threads of a task a machine holds are in that machine's T3 Code: everything here reaches them
  // through it. Built before the machines are (below), and only called after.
  const t3 = isRunner
    ? ownT3
    : withMachineThreads(ownT3, {
        remote: () => remoteWork,
        sync: () => fleetSync,
        services: deps.services,
        ...(overrides.log ? { log: overrides.log } : {}),
      });
  const reviews = createReviewFallbacks({
    services: deps.services,
    t3,
    // Cortex runs a task's review rounds and sends the board review to the machine that holds the task, which runs it in
    // its worktree there: the machine keeps no copy of the task to run rounds of its own (ADR 0042).
    // Stoppable here as well as there: a stop of the task ends it while it is still on its way.
    reviewOn: (machineId, task, job, round) =>
      stopper.guard(task.id, "a review", (signal) => reviewOnMachine(remoteWork)(machineId, task, job, round, signal)),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  // The user's MCP servers in each CLI, read from the CLI's own list (never written), as it lists them from a folder: a
  // run's worktree, where Claude Code also loads the project's `.mcp.json`, or the temp folder for the settings page.
  // Kept a minute per provider, CLI and folder (`claude mcp list` starts every server to check it); a Rescan reads again.
  const listUserMcp =
    overrides.listUserMcpServers ??
    ((provider: AgentHarness, cli: string | null, cwd = tmpdir()) =>
      listUserMcpServers(provider, { cli, cwd, userHome: deps.config.userHome }));
  const userMcpLists = new Map<string, { at: number; list: Promise<string[] | null> }>();
  const userMcpServersOf = (
    provider: AgentHarness,
    cwd: string = tmpdir(),
    refresh = false,
  ): Promise<string[] | null> => {
    const cli = harnessCliSetting(deps.services().settings.get(), provider);
    const key = JSON.stringify([provider, cli, cwd]);
    const now = Date.now();
    for (const [k, kept] of userMcpLists) if (now - kept.at >= 60_000) userMcpLists.delete(k);
    const kept = userMcpLists.get(key);
    if (kept && !refresh) return kept.list;
    const list = listUserMcp(provider, cli, cwd);
    userMcpLists.set(key, { at: now, list });
    return list;
  };
  // An import's agent runs on one of the user's machines, which are connected further down: only called after.
  const importer = createIssueImporter({
    services: deps.services,
    issues: gitHostIssues(hosts),
    machines: {
      pick: (need) => pickImportMachine(deps.services(), fleet, need),
      run: (machineId, spec, args, jobId) =>
        remoteWork.taskless(machineId, { scope: "machine" }, spec, args, { jobId }),
    },
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const settingsAsker = createSettingsAsker({
    services: deps.services,
    executor: headless,
  });
  const backupKeys = isCortex
    ? createBackupKeys({
        services: deps.services,
        runGit: overrides.backupGit ?? defaultRunGit,
        ...(overrides.backupSsh ? { ssh: overrides.backupSsh } : {}),
      })
    : null;
  const backupGit = backupKeys?.git ?? overrides.backupGit ?? overrides.runGit;
  let cloudBackup: CloudBackup | null = null;
  const backup = createBackupIntegration({
    services: deps.services,
    attachmentsDir: deps.config.attachmentsDir,
    instanceId: deps.config.instanceId,
    ...(backupGit ? { runGit: backupGit } : {}),
    // A server in the cloud has no folders of its user's to choose from.
    ...(isCortex ? { cloneDir: deps.config.backupDefaultDir } : {}),
    onRun: () => cloudBackup?.afterRun(),
    ...(overrides.runGit ? { projectGit: overrides.runGit } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  /** Archiving or restoring a board makes all of this anew. */
  const isArchived = () => (deps.server?.readOnly() ?? null) !== null;
  const bucketConfig = isCortex ? deps.config.bucket : null;
  const bucket = bucketConfig
    ? createBucketIntegration({
        bucket: bucketConfig,
        store: createBucketStore(bucketConfig, overrides.bucketFetch ? { fetch: overrides.bucketFetch } : {}),
        services: deps.services,
        dbPath: deps.config.dbPath,
        readOnly: isArchived(),
        listProblem: () => deps.server?.listCopyProblem() ?? null,
        ...(overrides.log ? { log: overrides.log } : {}),
        ...(overrides.now ? { now: overrides.now } : {}),
      })
    : null;
  if (backupKeys) {
    cloudBackup = createCloudBackup({
      services: deps.services,
      keys: backupKeys,
      backup,
      bucket,
      cloneDir: deps.config.backupDefaultDir,
      instanceId: deps.config.instanceId,
      defaultMachineName: () => deps.server?.defaultMachineName() ?? null,
      otherRemote: () => deps.server?.otherBackupRemote() ?? null,
      fetch: overrides.backupFetch ?? fetch,
    });
  }
  const inCloud = (): CloudBackup => {
    if (!cloudBackup) throw new AppError("VALIDATION", "Only a server in the cloud backs up with a deploy key");
    return cloudBackup;
  };
  const bringImage = async (id: string) => bucket?.bringImage(id);
  /**
   * A moved thread's options: the task's branches as its links name them, each on origin's refs so the new
   * worktree starts from what was pushed (the machine fetches first), and no worktree a machine kept from before.
   */
  const movedT3Options = (taskId: string, options: T3LaunchOptions): T3LaunchOptions =>
    withMovedT3Branches(deps.services().tasks.summary(taskId), options);
  /** Why a started task's session can't be opened again: the task has moved to another machine since. */
  const sessionMovedAway = (link: Extract<TaskLink, { kind: "agent_session" }>): string | null => {
    if (!link.taskId) return null;
    const s = deps.services();
    let task;
    try {
      task = s.tasks.summary(link.taskId);
    } catch {
      return null;
    }
    const holder = task.hold ? s.fleet.list().find((m) => m.id === task.hold!.machineId) : undefined;
    // A machine the board no longer has can't be told apart: left as it is.
    if (task.hold && !holder) return null;
    if (!leftBehind(task, link, holder?.instanceId ?? null)) return null;
    const was = link.ref.machine?.name ?? "this machine";
    const now = holder?.name ?? "this machine";
    return `This session ran on ${was}, and ${taskLabel(task)} has moved to ${now} since: its code is there now. Start a new session on it from the hand-off menu.`;
  };
  const sessions = createAgentSessionsIntegration({
    services: deps.services,
    bus: deps.bus,
    dirs: deps.config.sessionDirs,
    userHome: deps.config.userHome,
    machineId: deps.config.instanceId,
    always: deps.config.role === "runner",
    ...(isRunner ? {} : { movedAway: (link: Extract<TaskLink, { kind: "agent_session" }>) => sessionMovedAway(link) }),
    ...(overrides.processProbe ? { probe: overrides.processProbe } : {}),
    ...(overrides.terminalHost ? { host: overrides.terminalHost } : {}),
    ...(overrides.spawnTerminal ? { spawn: overrides.spawnTerminal } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  // Built once the machines are (below); only called after that.
  let remoteWork!: ReturnType<typeof createRemoteWork>;
  const transcripts = createSessionTranscriptReader({
    services: deps.services,
    claudeDir: deps.config.sessionDirs.claudeDir,
    // A session that ran on a connected machine is read there; a runner's own are read here.
    onMachine: (ref, offset) =>
      isRunner || ref.machine?.id === deps.config.instanceId ? null : remoteWork.transcript(ref, offset),
    readsHere: isRunner,
  });
  const sessionLaunch = createSessionLaunch({
    services: deps.services,
    // A runner holds no task for another machine; Cortex opens the sessions of the tasks its machines hold there.
    ...(isRunner
      ? {}
      : {
          remote: () => remoteWork,
          launchTarget: (taskId: string, moveTo?: string | null) => launchOn.target(taskId, moveTo),
          moves: (taskId: string, moveTo: string) => launchOn.move(taskId, moveTo) !== null,
        }),
  });
  /**
   * A CLI session, on the machine a Backlog task is handed to first when it is set to run on one (ADR 0020); its input
   * is checked before the hand-over, so a launch refused anyway hands nothing over.
   */
  const startSessionThere = (taskId: string, input: StartSessionInput, actor: string) => {
    // Only a session that writes code moves a started task (ADR 0020); a planning one runs where the task is.
    const moveTo = input.moveTo && sessionWritesCode(input.mode) ? input.moveTo : undefined;
    return launchOn.around(
      taskId,
      "session",
      actor,
      () => sessionLaunch.start(taskId, input, actor),
      () => {
        const machine = launchOn.target(taskId, moveTo);
        if (machine) sessionLaunch.checkOnMachine(taskId, input, machine);
      },
      moveTo,
    );
  };
  // A custom hand-off on a Backlog task set to run on a machine hands it there first (ADR 0020), as the dialogs do.
  const customHandoffs = createCustomHandoffLauncher({
    services: deps.services,
    boardUrl: () => boardUrlOf(deps.config),
    // Through the object, so tests can stand in for T3 Code here.
    launchThread: (taskId, input, actor) =>
      launchOn.around(taskId, "t3", actor, () => integrations.launchT3TaskThread(taskId, input, actor)),
    taskBranches: (taskId) => sessionLaunch.taskBranches(taskId),
    sessionOptions: (taskId) => sessionLaunch.options(taskId),
    startSession: (taskId, input, actor) => startSessionThere(taskId, input, actor),
  });
  // start_task_thread: the card's code hand-off without its dialog, on the same calls the custom hand-offs make.
  const taskLauncher = createTaskLauncher({
    services: deps.services,
    boardUrl: () => boardUrlOf(deps.config),
    launchThread: (taskId, input, actor) =>
      launchOn.around(taskId, "t3", actor, () => integrations.launchT3TaskThread(taskId, input, actor)),
    sessionOptions: (taskId) => sessionLaunch.options(taskId),
    startSession: (taskId, input, actor) => startSessionThere(taskId, input, actor),
  });
  // A provider or models check that ran behind a served answer found something new: open pages read it again.
  const providersRechecked = () => {
    try {
      deps.bus.publish({ type: "providers.changed", providers: deps.services().settings.get().providers });
    } catch (error) {
      // A check can outlast the database on shutdown.
      (overrides.log ?? console).warn(`[providers] couldn't announce a new check: ${messageOf(error)}`);
    }
  };
  const agentModels = createAgentModels({
    onChange: providersRechecked,
    services: deps.services,
    host: overrides.terminalHost ?? systemTerminalHost,
    ...(overrides.agentModelProbes ? { probes: overrides.agentModelProbes } : {}),
  });
  const providerLimits = createProviderLimits({
    services: deps.services,
    probes: {
      ...defaultProviderLimitProbes(overrides.terminalHost ?? systemTerminalHost),
      ...overrides.providerLimitProbes,
    },
  });
  const providers = createProviders({
    services: deps.services,
    mcpUrl: () => `http://127.0.0.1:${deps.config.port}/mcp`,
    host: overrides.terminalHost ?? systemTerminalHost,
    userHome: deps.config.userHome,
    t3Status: () => t3.status(),
    t3Refresh: () => t3.test(),
    models: (harness, refresh) => agentModels.harness(harness, refresh),
    onChange: providersRechecked,
    ...(overrides.providerProbes ? { probes: overrides.providerProbes } : {}),
  });
  // A Sail session's state comes from its run, which changes without the harness's files changing.
  const refreshSession = (sessionId: string) => {
    sessions.refreshSession(sessionId).catch((error: unknown) => {
      (overrides.log ?? console).warn(`[sessions] couldn't refresh ${sessionId}: ${messageOf(error)}`);
    });
  };
  // A Sail run ended: its headless session shows it at once.
  const runEnded = (run: SailRun) => {
    if (run.sessionId) refreshSession(run.sessionId);
  };
  // One `git fetch` per repository at a time, across the runner's worktrees and the engine's own reads.
  const repoGate = overrides.repoGate ?? createRepoGate();
  const localRunner =
    overrides.sailRunner ??
    createSailRunner({
      services: deps.services,
      ...(overrides.plainFolders ? { plainFolders: overrides.plainFolders } : {}),
      t3,
      worktreesDir: deps.config.worktreesDir,
      gate: repoGate,
      executor: headless,
      ...(overrides.sailGit ? { runGit: overrides.sailGit } : {}),
      userMcpServers: userMcpServersOf,
      sessionLinked: refreshSession,
      ...(isRunner ? { machine: thisMachine } : {}),
      ...(overrides.log ? { log: overrides.log } : {}),
    });
  /**
   * On a runner, a task in an epic delivered through an integration branch starts from that branch, made on origin
   * with this machine's own login when it isn't there yet: the board made it when the epic was set up, but it may
   * since have been deleted, and the board may be off.
   */
  const ensureEpicBranchHere = async (taskId: string | null): Promise<void> => {
    if (taskId) await ensureEpicBranchOf(deps.services().tasks.summary(taskId));
  };
  /** The same for a task read from what came with its run: a Cortex's, which this machine keeps no copy of. */
  const ensureEpicBranchOf = async (task: TaskSummary): Promise<void> => {
    const s = deps.services();
    const root = s.projects.get(task.projectId).workspaceRoot;
    if (task.kind === "epic" || !task.integrationBranch || !root) return;
    await ensureEpicBranch(overrides.sailGit ?? defaultRunGit, root, task.integrationBranch);
  };
  // Built with the runner host below; only called once a run starts.
  const t3Blocker = createT3Blocker({
    services: deps.services,
    t3: ownT3,
    status: () => runnerHost.interactive.t3Status(),
    agentMcp: () => agentMcpBlocker(() => providers.current()),
  });
  // On a runner, every run goes through this, whoever started it (fleet.md#work-on-the-machine).
  /** Whether a thread is in this computer's own T3 Code. */
  const ownThread = (link: ThreadLink) => isOwnThread(link, deps.config.instanceId, ownT3.status().environmentId);
  const jobs = createMachineJobs();
  const stopper = createTaskStopper({
    services: deps.services,
    jobs,
    t3: ownT3,
    ownThread,
    sessions: () => sessions,
    // A carried task's links as Cortex has them now; none while this machine works for no Cortex. Briefly: a stop
    // waits on it.
    currentLinks: async (taskId) =>
      deps.runner?.cortex()
        ? TaskLinksReply.parse(await bridge.request("taskLinks", { taskId }, CURRENT_LINKS_WITHIN_MS)).links
        : null,
    instanceId: deps.config.instanceId,
    worktreesDir: deps.config.worktreesDir,
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const machineRunner = createMachineRunner({
    services: deps.services,
    local: localRunner,
    t3Blocker,
    ownThread,
  });
  // A board sends the agent work of a task a machine holds to that machine, handing a task set to run on a machine to
  // it as it starts (fleet.md#choosing-the-machine); a runner does its work as a runner does (from origin,
  // in its own T3 Code or headless), whether its board sent it or its own Sail started it.
  // How this runner asks its Cortex something.
  const bridge = createBridgeChannel({ cortex: () => deps.runner?.cortex() ?? null });
  // What this machine starts for a task Cortex sent it, linked there from here too (carriedLinks.ts).
  const carriedLinker = createCarriedLinker({
    bridge,
    connected: () => Boolean(deps.runner?.cortex()),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const machineStarts = stopper.runner(machineRunner);
  const runner: Runner = isRunner
    ? {
        async start(request, update) {
          await ensureEpicBranchHere(request.run.taskId);
          return machineStarts.start(request, update);
        },
      }
    : {
        start: (request, update) =>
          handOverFirst(
            {
              services: deps.services,
              sync: fleetSync,
              waitOn: (taskId, machineId) => waitAfterFailure(deps.services(), fleet, taskId, machineId),
              pick: (taskId) => pickFor(deps.services(), fleet, taskId, new Date()),
            },
            // Outside the sending: a start on its way to a machine is stopped as one here (fleet.md#the-dispatch-fence).
            stopper.runner(remoteWork.runner(localRunner)),
          ).start(request, update),
      };
  // Whether the board's copy of each machine's held tasks is current after a wake: a runner holds no one else's.
  const heldFreshness = isRunner ? ALWAYS_SETTLED : createHeldFreshness(overrides.now);
  // Each project folder's `origin`, cached: Review PRs reads it on every pass for other people's PRs.
  const repoUrls = createRepoUrls(overrides.sailGit ?? defaultRunGit);
  const cortexPlacement = () =>
    cloudPlacement((taskId) => canTakeNow(deps.services(), fleet, taskId), {
      services: deps.services,
      handingOver: (taskId) => fleetSync.handingOver(taskId),
      pick: (taskId, roomOf) => pickFor(deps.services(), fleet, taskId, new Date(), roomOf),
      workMachine: (work, needsAgent) => workMachine(deps.services(), fleet, work, needsAgent, overrides.now?.()),
      taskWorkMachine: (taskId, needsAgent) =>
        taskWorkMachine(deps.services(), fleet, taskId, needsAgent, overrides.now?.()),
      onMachine: (machineId, projectId, needsAgent) =>
        namedWorkMachine(deps.services(), fleet, machineId, projectId, needsAgent),
    });
  const sail = createSailEngine({
    services: deps.services,
    bus: deps.bus,
    runner,
    ...(overrides.sailDebounceMs !== undefined ? { debounceMs: overrides.sailDebounceMs } : {}),
    baseMergeCheck: createBaseMergeChecks({
      services: deps.services,
      fleet: () => fleet,
      work: () => remoteWork,
      ...(overrides.now ? { now: () => overrides.now!().getTime() } : {}),
    }),
    gitHosts:
      overrides.sailGitHosts ??
      gitHostActions(hosts, merges, {
        mergeAutoMergeTask: (taskId, input, actor) =>
          mergeTaskPr({ services: deps.services(), merges, hosts }, taskId, input, actor),
        rereadPr: async (link) => {
          if (link.kind === "pr" && link.ref) await poller.reread({ ...link, ref: link.ref }, { quiet: true });
        },
      }),
    repoOf: async (project) => {
      // A cloud server has no folder: the address the project is known by names its repository.
      const url = project.workspaceRoot
        ? await repoUrls(project.workspaceRoot)
        : project.repository
          ? `https://${project.repository}`
          : null;
      return url ? remoteRepo(url) : null;
    },
    runEnded,
    boardUrl: () => boardUrlOf(deps.config),
    // Each candidate is one server's (fleet.md).
    placement: isRunner ? runnerPlacement() : cortexPlacement(),
    reminders: !isRunner,
    freshness: heldFreshness,
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const worktrees = createWorktreeCleanup({
    services: deps.services,
    ...(overrides.sailGit ? { runGit: overrides.sailGit } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const modelPrices = createModelPriceService({
    cachePath: deps.config.modelPricesPath,
    fetch: overrides.modelPricesFetch ?? ((input, init) => fetch(input, init)),
    enabled: () => deps.services().settings.get().modelPriceFetch,
    ...(deps.server ? { list: deps.server.priceList } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  // On a server with several boards the machines are the server's: one credential and one connection each, whichever
  // board uses them (ADR 0038).
  const shared = deps.server?.machines;
  const thisBoard = (instanceId?: string) => {
    const own = {
      instanceId: deps.config.instanceId,
      name: boardLabel(deps.services().settings.get().machineName, deps.server),
    };
    return shared ? shared.identityFor(instanceId, own) : own;
  };
  const connections =
    shared?.connections ??
    createMachineConnections({
      board: () => thisBoard(),
      active: (deviceId) => deps.services().devices.active(deviceId),
      readDescriptor,
      admit: (device, descriptor) => fleet.admit(device, descriptor),
      joined: (device, descriptor) => fleet.joined(device, descriptor),
      heartbeat: (deviceId, load) => fleet.heartbeat(deviceId, load),
      ...(isCortex
        ? {
            ask: async ({ device, instanceId }, boardId, method, params) => {
              if (boardId !== null) throw new Error(`There is no board ${boardId} on this server`);
              const machine = deps.services().fleet.byInstance(instanceId);
              if (!machine) throw new Error(`This board doesn't have ${device.name} as a machine`);
              return fleetSync.ask(machine.id, method, params);
            },
          }
        : {}),
      ...(overrides.log ? { log: overrides.log } : {}),
    });
  const contact = createMachineContact({
    services: deps.services,
    ...overrides.fleet?.contact,
    changed: () => deps.bus.publish({ type: "fleet.changed" }),
    ...(overrides.now ? { now: () => overrides.now!().getTime() } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const fleet: FleetIntegration = createFleetIntegration({
    services: deps.services,
    bus: deps.bus,
    connections,
    ownsConnections: !shared,
    ...(shared && deps.server
      ? {
          addressOn: (machine: MachineRecord) =>
            shared.addressOn(machine.instanceId, { id: deps.server!.boardId, instanceId: deps.config.instanceId }),
          boards: {
            worksHere: (machineId: string) => shared.worksFor(machineId, deps.server!.boardId),
            list: (machineId: string) => shared.boardsOf(machineId),
            set: (machineId: string, boardId: string, on: boolean) => shared.setWorksFor(machineId, boardId, on),
            setLimits: (machineId: string, boardId: string, limits: SailLimitsOverride | null) =>
              shared.setOverride(machineId, boardId, limits),
            replace: <T>(oldId: string, freshId: string, actor: string, run: () => T): T =>
              shared.replace(deps.server!.boardId, oldId, freshId, actor, run),
          },
        }
      : {}),
    ...(deps.server ? { revoked: (deviceId: string) => deps.server!.boards.credentialRevoked(deviceId) } : {}),
    client: createFleetClient({ connections }),
    open: createRouteOpener(connections),
    releaseUrl: deps.config.releaseUrl ?? null,
    joinAddress: () => joinAddressOf(deps.config),
    // Runs failed while the machine couldn't be reached are read again once it is, and corrected by how their jobs
    // ended.
    onConnected: (machineId) => {
      void reattacher.correct(machineId);
      // What its agents are, for Settings: in the background, and not while tests drive the link by hand.
      if (deps.config.pollers) machineProviders.connected(machineId);
      // The board's skills, unless it had them within the half hour.
      if (deps.config.pollers) skillSyncs.connected(machineId);
      // What was made there and what its agents used, for Stats and the task panels.
      if (deps.config.pollers) activityReports.connected(machineId);
      // Imports waiting for a machine: this one may read them.
      importer.retryWaiting();
    },
    onHeard: (machineId) => contact.heard(machineId),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  remoteWork = createRemoteWork({
    services: deps.services,
    fleet,
    bringImage,
    runGit: overrides.runGit ?? defaultRunGit,
    ...(overrides.fleet?.retryMs !== undefined ? { retryMs: overrides.fleet.retryMs } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const machineProviders: MachineProvidersIntegration = createMachineProviders({
    services: deps.services,
    remoteWork,
    publish: (event) => deps.bus.publish(event),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const projectChecks = createProjectChecks({
    services: deps.services,
    fleet,
    work: remoteWork,
    generator: createChecklistGenerator({
      services: deps.services,
      fleet,
      work: remoteWork,
      bus: deps.bus,
      ...(overrides.log ? { log: overrides.log } : {}),
    }),
    bus: deps.bus,
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const skillSyncs = createSkillSyncs({
    services: deps.services,
    fleet,
    work: remoteWork,
    bus: deps.bus,
    ...(overrides.now ? { now: () => overrides.now!().getTime() } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  let unfollowSkills: (() => void) | null = null;
  const activityReports = createActivityReports({
    services: deps.services,
    fleet,
    work: remoteWork,
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const machineProjects = createMachineProjects({
    services: deps.services,
    fleet,
    work: remoteWork,
    checks: projectChecks,
    bus: deps.bus,
    runGit: overrides.runGit ?? defaultRunGit,
    ...(overrides.log ? { log: overrides.log } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  const machineFixes = createMachineFixes({
    services: deps.services,
    fleet,
    work: remoteWork,
    bus: deps.bus,
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  // What a runner answers its board with. Built in either role (it costs nothing until asked), used by a runner's.
  let restartRunner: (() => void) | null = null;
  const fleetSync = createFleetSync({
    services: deps.services,
    fleet,
    work: remoteWork,
    sail: {
      sync: (machineId) => sailSync.sync(machineId),
      observe: (machineId, held) => sailSync.observe(machineId, held),
      settled: (machineId, held) => sailSync.settled(machineId, held),
    },
    freshness: heldFreshness,
    contact,
    bringImage,
    bus: deps.bus,
    runGit: overrides.runGit ?? defaultRunGit,
    ...(overrides.fleet?.retryMs !== undefined ? { retryMs: overrides.fleet.retryMs } : {}),
    ...(overrides.fleet?.pollWaitMs !== undefined ? { pollWaitMs: overrides.fleet.pollWaitMs } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  // A session from the hand-off window on a Backlog task set to run on a machine hands the task there first (ADR 0020).
  const launchOn: LaunchHandOver = isRunner
    ? noLaunchHandOver
    : createLaunchHandOver({
        services: deps.services,
        fleet: () => fleet,
        sync: () => fleetSync,
        remote: () => remoteWork,
        runGit: overrides.sailGit ?? defaultRunGit,
        // The user's own start: Sail's quiet hours and caps don't hold it.
        ...(isCortex
          ? {
              pick: (taskId: string) =>
                pickFor(deps.services(), fleet, taskId, new Date(), undefined, { byHand: true }),
            }
          : {}),
        ...(overrides.log ? { log: overrides.log } : {}),
      });
  // Runs a restart left going on a machine: here, where both the job reads and the machine's log are in reach.
  const reattacher = createReattacher({
    services: deps.services,
    work: remoteWork,
    pump: (machineId) => fleetSync.pump(machineId),
    comingUp: (machineId) => fleet.comingUp(machineId),
    runEnded,
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const sailSync = createSailSync({
    services: deps.services,
    fleet,
    bus: deps.bus,
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  // A run's job is counted once, by its run here (adopted), not again as a job.
  const workInFlight = () =>
    deps.services().sail.status().active.length + jobs.inFlight((kind) => kind !== "run" && kind !== "project-run");
  const folders: FolderRules = {
    // The user's home as configured (a sandbox's runner has its own), which `~` means in what they type.
    home: overrides.runnerHost?.home?.() ?? deps.config.userHome,
    // The runner's own: its data dir (its database, the old clones in `repos/`) and its worktrees.
    forbidden: [dirname(deps.config.reposDir), deps.config.worktreesDir],
    runGit: overrides.sailGit ?? defaultRunGit,
    machineName: () => deps.services().settings.get().machineName,
  };
  const seenAgents = createSeenAgents();
  const runnerLogins = createLoginDetector(overrides.runnerHost?.logins, {
    machineName: () => deps.services().settings.get().machineName,
    pushTargets: () =>
      deps
        .services()
        .workingCopies.boardProjects()
        // A project with no repository has nothing to push.
        .filter(({ remoteUrl }) => remoteUrl !== null)
        // A runner's projects push from the folder the user chose (ADR 0019): none yet reads as not set up, not as the
        // clone it made by itself before.
        .map(({ boardId, project, checkout }) => ({ projectId: boardId, title: project.title, dir: checkout })),
  });
  const runnerReadiness = createReadinessDetector(
    {
      enabledProviders: () =>
        deps
          .services()
          .settings.get()
          .providers.filter((p) => p.enabled)
          .map((p) => p.id),
      liveItems: () => {
        const links = t3LinksReadinessItem(deps.config.t3Home, deps.config.userHome);
        return links ? [links] : [];
      },
    },
    overrides.runnerHost?.readiness,
  );
  const checkouts = createCheckouts({
    dir: deps.config.reposDir,
    machineName: () => deps.services().settings.get().machineName,
    ...(overrides.runnerHost?.clone ? { clone: overrides.runnerHost.clone } : {}),
  });
  const machineWorkInFlight = () => deps.runner?.workInFlight() ?? workInFlight();
  // How a project's checks find and start programs on this machine: the checklist's, and a base merge's.
  const checkHost = {
    loginPath: createLoginPath(),
    platform: process.platform,
    ...(process.env.PATHEXT ? { pathExt: process.env.PATHEXT } : {}),
    ...(process.env.ComSpec ? { comSpec: process.env.ComSpec } : {}),
  };
  const release = createRunnerRelease({
    services: deps.services,
    jobs,
    runGit: overrides.sailGit ?? defaultRunGit,
    worktreesDir: deps.config.worktreesDir,
    instanceId: deps.config.instanceId,
    stopper,
    threadWorktree: async (link) =>
      ownThread(link) ? ((await ownT3.threadWorkspace(link))?.worktreePath ?? null) : null,
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const runnerHost: RunnerHost = {
    seenAgents,
    folders,
    jobs,
    release,
    stopper,
    workInFlight,
    machineWorkInFlight,
    work: createRunnerWork({
      services: deps.services,
      jobs,
      runner: machineStarts,
      stopper,
      linker: carriedLinker,
      startCheck: async (runId) =>
        StartCheckReply.parse(await bridge.request("startCheck", { runId } satisfies StartCheckParams)).refusal,
      ensureEpicBranch: ensureEpicBranchOf,
      // The session's state follows its run, which ended without the harness's files changing.
      runEnded: refreshSession,
      runShell: overrides.runShell ?? runShellCommand,
      runScript: overrides.runScript ?? runScript,
      operations: overrides.runnerHost?.operations ?? [
        ...machineOperations({ folders, checks: checkHost }),
        baseMergeCheckOperation({
          checks: checkHost,
          gate: repoGate,
          ...(overrides.log ? { log: overrides.log } : {}),
        }),
        ...fixOperations({
          readiness: runnerReadiness,
          logins: runnerLogins,
          t3Home: deps.config.t3Home,
          userHome: deps.config.userHome,
        }),
        projectChecklistOperation({
          agent: headless,
          cliFor: (provider) => harnessCliSetting(deps.services().settings.get(), provider),
        }),
        reviewTaskOperation({
          instanceId: deps.config.instanceId,
          runHeadless: overrides.runHeadless ?? createHeadlessReviewer(headless),
          cliFor: (provider) => harnessCliSetting(deps.services().settings.get(), provider),
          threadWorkspace: (link) => ownT3.threadWorkspace(link),
        }),
        settingsAskOperation(settingsAsker),
        ...importOperations({
          agent: headless,
          cliFor: (provider) => harnessCliSetting(deps.services().settings.get(), provider),
          ...(overrides.listMcpServers ? { listClaudeMcp: overrides.listMcpServers } : {}),
          userMcpServers: (provider) => userMcpServersOf(provider),
          ...(overrides.log ? { log: overrides.log } : {}),
        }),
        ...skillOperations(() => deps.services().skillSync),
        activityReadOperation({
          runGit: overrides.sailGit ?? defaultRunGit,
          usage: { report: (input) => deps.services().usage.report(input) },
        }),
        ...folderOperations(),
      ],
      ...(overrides.runnerHost?.home ? { home: overrides.runnerHost.home } : {}),
      ...(overrides.log ? { log: overrides.log } : {}),
    }),
    bridge,
    checkouts,
    logins: runnerLogins,
    readiness: runnerReadiness,
    repoGate,
    // One for the machine, the first store's: the others' calls to update come to it.
    updater:
      deps.runner?.machine?.updater ??
      createSelfUpdater({
        // The restart takes every store's work down.
        runsInFlight: machineWorkInFlight,
        ...(deps.config.insideCortex ? { withApp: true } : {}),
        restart: () => restartRunner?.(),
        ...(overrides.log ? { log: overrides.log } : {}),
        ...overrides.runnerHost?.update,
      }),
    onRestart: (restart) => {
      restartRunner = restart;
    },
    t3Projects: createRunnerT3Projects({
      services: deps.services,
      t3: ownT3,
      t3Status: () => runnerHost.interactive.t3Status(),
      runGit: overrides.sailGit ?? defaultRunGit,
      home: folders.home,
    }),
    interactive: createRunnerInteractive({
      services: deps.services,
      t3: ownT3,
      runGit: overrides.sailGit ?? defaultRunGit,
      worktreesDir: deps.config.worktreesDir,
      machine: thisMachine,
      linker: carriedLinker,
      detached: {
        platform: overrides.detachedSessions?.platform ?? process.platform,
        run: overrides.detachedSessions?.run ?? runProcess,
        // Beside the sessions' worktrees, in the data dir: each script removes itself once tmux has read it.
        scriptsDir: join(deps.config.worktreesDir, "session-scripts"),
        machine: () => thisMachine().name,
        log: overrides.log ?? console,
      },
      // A store of another board on this machine (ADR 0038) gives its sessions its own address.
      mcpUrl: () => boardMcpUrl(deps.config),
      // The desktop app's server has a token, and so does a runner beside it.
      mcpToken: () => deps.config.token ?? null,
      ...(overrides.now ? { now: () => overrides.now!().getTime() } : {}),
    }),
  };
  let started = false;
  /** Each epic's count of delivery switches asked for: a branch made for an earlier one sets nothing once it is done. */
  const deliverySwitches = new Map<string, number>();
  let warmTimer: NodeJS.Timeout | null = null;
  // So the first page to ask doesn't wait for them. Only the added providers: a scan starts the CLI.
  const warmProviderCaches = () => {
    const settings = deps.services().settings.get();
    const scans = AgentHarness.options
      .filter((harness) => providerActive(settings, harness))
      .map((harness) => agentModels.harness(harness));
    Promise.all([providers.status(), ...scans]).catch((error: unknown) => {
      (overrides.log ?? console).warn(`[providers] couldn't check the providers at start: ${messageOf(error)}`);
    });
  };
  const usageSweep = createUsageSweep(() => deps.services().usage, overrides.log ?? console);
  const loopMonitor = createLoopMonitor({ log: overrides.log ?? console });

  const integrations: Integrations = {
    t3Status: () => t3.status(),
    gitHostStatuses: () => hosts.statuses(),
    githubApp,
    prHostHoldsTasks: (host) => hosts.holdsTasks(host),
    prAgentHints: (pr) => hosts.agentHints(pr),
    runTools,
    modelPrices,
    fleet,
    fleetSync,
    stopTask: async (taskId, reason) => {
      // All at once: what is on its way to a machine stops here, what has started stops on the machine that holds the
      // task, and on each machine an agent was sent to for it while no machine held it.
      const s = deps.services();
      // First, and kept: what is on its way to a machine for the task, sent before now, goes nowhere there or here
      // (fleet.md#the-dispatch-fence), however the stops below fare.
      // A count that can't be moved on (a database that refuses the write) still lets the stops below run.
      let fence: number | undefined;
      try {
        fence = s.holds.stopped(taskId);
      } catch (error) {
        (overrides.log ?? console).warn(
          `[fleet] couldn't count a stop of a task; stopping it anyway: ${messageOf(error)}`,
        );
      }
      const holder = s.holds.get(taskId)?.machineId ?? null;
      const sentTo = isRunner
        ? []
        : s.sail
            .runsForTask(taskId, 50)
            .filter((run) => !run.dryRun && SAIL_ACTIVE_STATUSES.includes(run.status))
            .flatMap((run) => {
              const machineId = s.sail.ranOnOf(run);
              return machineId && machineId !== holder ? [machineId] : [];
            });
      // Named now: a machine removed while its stop is on its way would make the name throw, and the whole stop with it.
      const nameOf = (machineId: string) => {
        try {
          return s.fleet.get(machineId).name;
        } catch {
          return machineId;
        }
      };
      const names = new Map([...new Set(sentTo)].map((machineId) => [machineId, nameOf(machineId)]));
      const [here, heldOut, ...others] = await Promise.all([
        stopper.stop(taskId, reason),
        fleetSync.stopHeld(taskId, fence).then(
          (held) => ({ held }),
          (error: unknown) => ({ error }),
        ),
        ...[...names].map(([machineId, name]) =>
          fleetSync.stopOn(taskId, machineId, fence).catch((error: unknown): StoppedWork => ({
            stopped: [],
            left: [`what runs on ${name} (${messageOf(error)})`],
          })),
        ),
      ]);
      // A holder that can't be reached is the stop's whole answer only when nothing else stopped: what did stop here
      // or elsewhere is reported, and the holder goes with what was left.
      const stoppedElsewhere = [here, ...others].some((w) => w.stopped.length > 0);
      if ("error" in heldOut && !stoppedElsewhere) throw heldOut.error;
      const held: StoppedWork | null =
        "error" in heldOut ? { stopped: [], left: [messageOf(heldOut.error)] } : heldOut.held;
      const all = [here, ...(held ? [held] : []), ...others];
      return {
        stopped: [...new Set(all.flatMap((w) => w.stopped))],
        left: [...new Set(all.flatMap((w) => w.left))],
      };
    },
    heldFreshness,
    sailSync,
    runnerHost,
    remoteWork,
    machineProviders,
    machineProjects,
    projectChecks,
    skillSyncs,
    machineFixes,
    activity: activityReports,
    reattach: async (runs) => {
      await Promise.all(runs.map(({ run, machineId }) => reattacher.reattach(run, machineId)));
    },
    readSessionTranscript: (ref, offset) => transcripts.readSession(ref, offset),
    async linkStatus(request) {
      const [sessionsRead, threads] = await Promise.all([
        sessions.statusOf(request.sessions),
        ownT3.threadStatus(request.threads),
      ]);
      const reply: LinkStatusReply = {
        sessions: request.sessions.flatMap((ref) => {
          const snapshot = sessionsRead.get(sessionKey(ref));
          return snapshot ? [{ sessionId: ref.sessionId, snapshot }] : [];
        }),
        threads: [...(threads ?? [])].map(([threadId, snapshot]) => ({ threadId, snapshot })),
      };
      // Kept for this runner's own count of its agents at work (fleet/runner/share.ts), which has no links to read.
      seenAgents.record(reply, new Date());
      return reply;
    },
    start() {
      if (!deps.config.pollers || started) return;
      started = true;
      bucket?.start();
      // Its images may still be on their way to or from the bucket. It does nothing else by itself.
      if (isArchived()) return;
      loopMonitor.start();
      hosts.start();
      poller.start();
      backup.start();
      // A runner runs no Sail of its own: Cortex decides every run and sends it as a job (ADR 0044).
      if (!isRunner) sail.start();
      modelPrices.start();
      // Review rounds live on Cortex alone (ADR 0042): its watchdog nudges, reviews or stalls them, and puts back the
      // ones a restart cut short. A runner keeps none.
      if (!isRunner) reviews.start();
      // What these read and tidy is on the user's computer: T3 Code, sessions, worktrees, transcripts.
      if (!isCortex) {
        t3.start();
        sessions.start();
        worktrees.start();
        usageSweep.start();
      }
      // A runner connects to no machines: it is one.
      if (deps.config.role !== "runner") {
        fleet.start();
        fleetSync.start();
        sailSync.start();
        projectChecks.start();
        // A skill, a machine's choice or the providers switched on changed, or a restore replaced them: the machines get the
        // new list.
        unfollowSkills = deps.bus.subscribe((event) => {
          if (event.type === "skills.changed" || event.type === "providers.changed" || event.type === "board.reset") {
            skillSyncs.changed();
          }
        });
        activityReports.start();
      }
      if (isCortex) return;
      providers.seedFromDetection().catch((error: unknown) => {
        (overrides.log ?? console).warn(`[providers] couldn't add the providers detection found: ${messageOf(error)}`);
      });
      warmTimer = setTimeout(warmProviderCaches, WARM_PROVIDERS_AFTER_MS).unref();
    },
    stop() {
      started = false;
      loopMonitor.stop();
      if (warmTimer) clearTimeout(warmTimer);
      hosts.stop();
      poller.stop();
      t3.stop();
      reviews.stop();
      backup.stop();
      bucket?.stop();
      sessions.stop();
      sail.stop();
      worktrees.stop();
      usageSweep.stop();
      modelPrices.stop();
      fleet.stop();
      fleetSync.stop();
      sailSync.stop();
      projectChecks.stop();
      unfollowSkills?.();
      unfollowSkills = null;
      skillSyncs.stop();
      activityReports.stop();
      importer.stop();
      // The machine's, which the first store stops.
      if (!deps.runner?.machine) runnerHost.updater.stop();
      // Cortex's read of the log held open here ends now, rather than when its wait runs out on a closed database.
      bridge.wake();
    },
    t3ThreadUsage: (threadId) => t3.threadUsage(threadId),
    sessionTranscript: (taskId, input) => transcripts.read(taskId, input),
    askSettings: (input) => settingsAsker.ask(input),
    startImport: (taskId) => importer.start(taskId),
    resumeImports: () => importer.resume(),
    listT3Projects: () => t3.listProjects(),
    importT3Projects: (ids) => t3.importProjects(ids),
    async refreshLink(linkId) {
      const link = deps.services().links.get(linkId);
      // A session or thread linked just now has its tokens read at once, not at the next sweep.
      try {
        if (link.kind === "agent_session") await deps.services().usage.scanSession({ ...link.ref, fresh: true });
        // A thread in a machine's T3 Code has its tokens read there, and they arrive with its activity reports.
        if (link.kind === "t3_thread" && !link.ref.machine)
          void deps
            .services()
            .usage.scanThread(link.ref.threadId)
            .catch(() => false);
      } catch (error) {
        (overrides.log ?? console).warn(`[usage] ${linkId}: ${messageOf(error)}`);
      }
      if (await poller.refresh(link)) return;
      if (await sessions.refresh(link)) return;
      await t3.refresh(link);
    },
    prLinked(linkId) {
      void poller.pollLink(linkId);
    },
    taskViewed: (taskId) => poller.viewTask(taskId),
    async mergePr(linkId, input) {
      await merges.merge(deps.services().links.get(linkId), input);
    },
    mergeWarning: (linkId) =>
      mergeBusy(deps.services(), deps.services().links.get(linkId).taskId, (taskId) => fleetSync.handingOver(taskId)),
    mergeTaskPr: (taskId, input, actor) =>
      mergeTaskPr(
        {
          services: deps.services(),
          merges,
          hosts,
          busy: (id) =>
            mergeBusy(deps.services(), id, (t) => fleetSync.handingOver(t), { self: input.self, forAgent: true }),
        },
        taskId,
        { method: input.method },
        actor,
      ),
    async setEpicDelivery(epicId, delivery, actor) {
      const s = deps.services();
      const epic = s.tasks.summary(epicId);
      if (epic.kind !== "epic")
        throw new AppError("VALIDATION", `${taskLabel(epic)} isn't an epic; only epics have a delivery`);
      // The latest switch wins: one made while a branch was still being made isn't undone when that ends.
      const asked = (deliverySwitches.get(epicId) ?? 0) + 1;
      deliverySwitches.set(epicId, asked);
      const integrate = (branch: string) =>
        deliverySwitches.get(epicId) === asked
          ? s.tasks.setDelivery(epicId, "integration", branch, actor)
          : s.tasks.detail(epicId);
      if (delivery === "main") return s.tasks.setDelivery(epicId, "main", null, actor);
      // Already on it: nothing to make. A branch kept from an earlier switch is used again.
      if (epic.delivery === "integration" && epic.integrationBranch) return s.tasks.detail(epicId);
      const project = s.projects.get(epic.projectId);
      const branch = epicBranchName(epic);
      const couldnt = `Couldn't make the epic's branch ${branch}: `;
      const failed = (error: unknown) =>
        error instanceof AppError
          ? new AppError(error.code, `${couldnt}${error.message}`, error.details)
          : toAppError(error, couldnt);
      // A cloud server has no folder to push from: it makes the branch on the host, with its GitHub App (ADR 0034).
      if (isCortex) {
        const at = project.repository ? repositoryAt(project.repository) : null;
        if (!at) {
          throw new AppError(
            "VALIDATION",
            `${project.title} has no repository address, so there is no repository to make the epic's branch in`,
          );
        }
        const host = await hosts.resolve(at.host);
        if (!host) throw new AppError("VALIDATION", `No git host this server knows serves ${at.host}`);
        try {
          await host.ensureBranch(at, branch);
        } catch (error) {
          throw failed(error);
        }
        return integrate(branch);
      }
      if (!project.workspaceRoot) {
        throw new AppError(
          "VALIDATION",
          `${project.title} has no workspace folder, so there is no repository to make the epic's branch in`,
        );
      }
      try {
        await ensureEpicBranch(overrides.sailGit ?? defaultRunGit, project.workspaceRoot, branch);
      } catch (error) {
        throw new AppError("VALIDATION", `${couldnt}${messageOf(error)}`);
      }
      return integrate(branch);
    },
    testT3: () => t3.test(),
    connectT3: (value) => t3.connect(value),
    async t3LaunchOptions(taskId, handoffId, moveTo) {
      const choice = handoffId ? customHandoffs.get(handoffId).model : undefined;
      // The task's branches come from git, beside T3's options; a git failure only leaves the pinned group out.
      // A Backlog task handed to a machine when the thread starts: that machine's T3 Code, and none of the branches here.
      // A started task moved there for this thread: the branches its links name, which that machine fetches.
      // Moved, here or there, the thread starts from what is pushed: the branches the links name, from origin.
      const moving = moveTo ? launchOn.move(taskId, moveTo) : null;
      if (launchOn.target(taskId, moveTo)) {
        const options = await launchOn.t3Options(taskId, choice, moveTo);
        return moving ? movedT3Options(taskId, options) : { ...options, taskBranches: [] };
      }
      const [options, taskBranches] = await Promise.all([
        t3.launchOptions(taskId, choice),
        sessionLaunch.taskBranches(taskId).catch(() => []),
      ]);
      return { ...options, taskBranches };
    },
    t3ModelCatalog: () => t3.modelCatalog(),
    startT3Thread: (taskId, input, actor) => {
      // A follow-up on finished work asks about it and writes no code, so it doesn't move the task (ADR 0020). Plan
      // with me isn't sent with a thread; the window leaves `moveTo` out for it.
      const task = deps.services().tasks.summary(taskId);
      const followUp = isFollowUpThread(task.status, input.followUp);
      const moveTo = followUp ? undefined : input.moveTo;
      return launchOn.around(taskId, "t3", actor, () => t3.startThread(taskId, input, actor), undefined, moveTo);
    },
    moveCheck: (taskId, to, kind) => launchOn.moveCheck(taskId, to, kind),
    machinePickNow: (taskId) => launchOn.pickNow(taskId),
    chooseRunOn: (taskId, runOn, actor) => launchOn.choose(taskId, runOn, actor),
    launchT3TaskThread: (taskId, input, actor) => t3.launchTaskThread(taskId, input, actor),
    launchTask: (taskId, input, actor) => taskLauncher.launch(taskId, input, actor),
    launchWhere: (taskId, via) => launchOn.startsOn(taskId, via, remoteWork.holder(taskId)),
    messageT3Thread: (link, text) => t3.sendToThread(link, text, randomUUID(), { asTyped: true }),
    async resolveLinkInput(input) {
      // A thread linked on a runner is in this machine's T3 Code: the link says so, for the board it is shown on.
      const here = (ref: T3ThreadRef): T3ThreadRef => (isRunner ? { ...ref, machine: thisMachine() } : ref);
      if (input.t3Thread) return { input: { ...input, t3Thread: here(input.t3Thread) } };
      // An explicit kind other than t3_thread means the caller chose how to read the value.
      if (!input.value || (input.kind && input.kind !== "t3_thread")) return { input };
      const resolved = await t3.resolveThread(input.value);
      if (!resolved) return { input };
      const { value: _value, ...rest } = input;
      return {
        input: { ...rest, t3Thread: here(resolved.ref) },
        ...(resolved.warning ? { warning: resolved.warning } : {}),
      };
    },
    resumeCommand: (linkId, mode) => sessions.resumeCommand(linkId, mode),
    resumeSession: (linkId, input) => sessions.resume(linkId, input),
    terminalInfo: () => sessions.terminalInfo(),
    providers: (refresh, parts) => providers.status(refresh, parts),
    agentModels: (refresh) => agentModels.status(refresh),
    providerLimits: (refresh) => providerLimits.read({ refresh }),
    demoProviderLimits: (list) => providerLimits.demo(list),
    userMcpServers: (provider, refresh) => userMcpServersOf(provider, undefined, refresh),
    sessionLaunchOptions: (taskId, handoffId, moveTo) =>
      sessionLaunch.options(taskId, handoffId ? customHandoffs.get(handoffId).model : undefined, moveTo),
    startCustomHandoff: (taskId, handoffId, input, actor) => customHandoffs.start(taskId, handoffId, input, actor),
    startSession: (taskId, input, actor) => startSessionThere(taskId, input, actor),
    sailPass() {
      if (started) void sail.pass();
    },
    sailPlaces: () => (isCortex ? sailPlaces(deps.services(), fleet, overrides.now?.()) : []),
    sailPlace: (work) => (isCortex ? sailPlace(deps.services(), fleet, work, overrides.now?.()) : null),
    async sailSettled() {
      await sail.pass();
      await sail.idle();
    },
    bringImage,
    backupStatus: () => backup.status(),
    runBackup: () => backup.run(),
    backupMachines: () => backup.machines(),
    backupHistory: (machine) => backup.history(machine),
    backupDiff: (source) => backup.diff(source),
    restoreBackupTasks: (input, actor) => backup.restoreTasks(input, actor),
    restoreBackupBoard: (input) => backup.restoreBoard(input),
    backupMachineTasks: (machine) => backup.machineTasks(machine),
    importBackupTasks: (input, actor) => backup.importTasks(input, actor),
    cloudBackups: () => inCloud().status(),
    backupDeployKey: (repository) => inCloud().deployKey(repository),
    checkBackupDeployKey: async () => inCloud().check(),
    connectCloudBackup: async (machineName) => inCloud().connect(machineName),
    disconnectCloudBackup: async () => inCloud().disconnect(),
  };
  if (!isCortex) return integrations;
  return inTheCloud(integrations, {
    link: (id) => deps.services().links.get(id),
    onMachine(taskId, moveTo) {
      const moving = launchOn.move(taskId, moveTo);
      return (moving ? moving.to : (remoteWork.holder(taskId) ?? launchOn.target(taskId))) !== null;
    },
    unpicked: (taskId) => (remoteWork.holder(taskId) ? null : launchOn.unpicked(taskId)),
    isFollowUp: (taskId, followUp) => isFollowUpThread(deps.services().tasks.summary(taskId).status, followUp),
    handoffTarget: (handoffId) => customHandoffs.get(handoffId).target,
    assertApproved: (taskId) => deps.services().approvals.assertApproved(taskId),
    approveStart: (taskId, seen) => deps.services().approvals.start(taskId, { seen }),
    async openOnMachine(link) {
      // It runs an agent on the user's machine, as a start does: the owner's alone.
      if (!isOwner()) {
        throw new AppError("NEEDS_APPROVAL", "Only the user opens a session again, signed in on the board");
      }
      const opened = await remoteWork.openSession(link.taskId, link.id);
      return {
        launched: true,
        command: tmuxAttachCommand(opened.tmux),
        error: null,
        detached: { machine: opened.machine.name, tmux: opened.tmux, state: opened.state },
      };
    },
  });
}
