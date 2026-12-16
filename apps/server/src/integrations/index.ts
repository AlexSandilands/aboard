import { dirname, join } from "node:path";
import { createUsageSweep } from "./usageSweep.ts";
import { createLoopMonitor } from "./loopMonitor.ts";
import { withMovedT3Branches } from "./sessionLaunch.ts";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { listUserMcpServers } from "./userMcp.ts";
import {
  AgentHarness,
  cliSessionAvailability,
  harnessCliSetting,
  MachineReview,
  providerActive,
  REVIEW_TASK_OPERATION,
  taskLabel,
  epicBranchName,
  repositoryAt,
  planningSessionLabel,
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
} from "@repo/contracts";
import { joinAddressOf } from "../http/addresses.ts";
import { createWorktreeCleanup } from "../sail/cleanup.ts";
import { ensureEpicBranch } from "../sail/epicBranch.ts";
import { createDigestGenerator } from "../sail/digest.ts";
import { createSailEngine } from "../sail/engine.ts";
import { createSailRunner } from "../sail/runner.ts";
import type { Automation, Runner } from "../sail/types.ts";
import type { RunShell } from "./shellCommand.ts";
import type { RunScript } from "./scriptRunner.ts";
import type { EventBus } from "../bus.ts";
import { boardLabel } from "../boards/label.ts";
import type { BoardScope } from "../boards/types.ts";
import { boardMcpUrl, boardUrlOf, type Config } from "../config.ts";
import type { SignInProvider } from "./signIn/types.ts";
import { tasksToPlan } from "../services/planning.ts";
import type { Services } from "../services/types.ts";
import { createAgentModels, type AgentModelProbes } from "./agentModels.ts";
import { createAgentSessionsIntegration, type ProcessProbe, sessionKey } from "./agentSessions.ts";
import { createRepoGate, gateFetches } from "../sail/repoGate.ts";
import { createBackupIntegration, defaultRunGit, type RunGit } from "./backup.ts";
import type { RunGh } from "./gh.ts";
import { createTakeOver } from "./fleet/handoverFork.ts";
import { createTaskStopper } from "./stopTask.ts";
import { createBackupSetup } from "./backupSetup.ts";
import { createBackupKeys, createCloudBackup, type CloudBackup } from "./cloudBackup.ts";
import { createBucketIntegration } from "./bucket/index.ts";
import { createBucketStore } from "./bucket/s3.ts";
import { toAppError } from "./gitHost.ts";
import { createGitHosts, gitHostActions, gitHostIssues, type GitHostActions } from "./gitHosts.ts";
import { createGithubApp, githubAppLogin, githubRepositories } from "./githubApp.ts";
import { createGithubHost } from "./githubHost.ts";
import { createRepoUrls } from "./gitRemote.ts";
import { createRepositoryAddresses } from "./repositoryAddresses.ts";
import { createRunTokens } from "../mcp/runTokens.ts";
import { RUN_TOOLS_PATH, type RunHost, type RunToolsContext } from "../mcp/runTools.ts";
import { mergeBusy } from "./mergeBusy.ts";
import { createPrMerges } from "./prMerge.ts";
import { createPrPoller } from "./prPoller.ts";
import { messageOf } from "./util.ts";
import { mergeTaskPr } from "./mergeTaskPr.ts";
import type { HeadlessDriver, RunAgent } from "./headlessAgent.ts";
import { createHeadlessExecutor, type HeadlessExecutor } from "./headlessExecutor.ts";
import type { ClaudeMcpListing, RunImport } from "./headlessImport.ts";
import { createHeadlessReviewer, type RunHeadless } from "./headlessReview.ts";
import { createIssueImporter } from "./issueImport.ts";
import type { MachineRecord } from "../db/repos/fleet.ts";
import { createFleetClient, readDescriptor } from "./fleetClient.ts";
import type { RunnerScope } from "../runner/types.ts";
import { createFleetSecrets, createMemoryFleetSecrets, type FleetSecrets } from "./fleetSecrets.ts";
import { createBridgeChannel } from "./fleet/bridgeChannel.ts";
import { askGoAheadFirst } from "./fleet/goAhead.ts";
import { createCheckouts, type CloneRepo } from "./fleet/checkouts.ts";
import { createMachineContact } from "./fleet/contact.ts";
import { createMachineConnections } from "./fleet/connections.ts";
import { createFleetIntegration, type FleetIntegration } from "./fleet/index.ts";
import { ALWAYS_SETTLED, createHeldFreshness } from "./fleet/freshness.ts";
import { createFleetSync } from "./fleet/sync.ts";
import { createSailSync } from "./fleet/sailSync.ts";
import { createRunnerRelease } from "./fleet/runnerRelease.ts";
import { createStuckStarts } from "./fleet/stuckStarts.ts";
import { pickFor } from "./fleet/picking.ts";
import { canTakeNow, handOverFirst, waitAfterFailure } from "./fleet/startOn.ts";
import { sailPlace, sailPlaces, taskWorkMachine, workMachine } from "./fleet/workWait.ts";
import { createLaunchHandOver, noLaunchHandOver, type LaunchHandOver } from "./fleet/launchOn.ts";
import { taskRunsOn } from "../services/runOn.ts";
import { createMachineJobs } from "./fleet/jobs.ts";
import { createReattacher } from "./fleet/reattach.ts";
import { createMachineFixes } from "./fleet/fixes.ts";
import { createMachineProjects } from "./fleet/projects.ts";
import { createProjectChecks } from "./fleet/projectChecks.ts";
import { createChecklistGenerator } from "./projectChecklist.ts";
import { createRemoteWork } from "./fleet/remoteWork.ts";
import { createRunnerInteractive } from "./fleet/runnerInteractive.ts";
import { runProcess, type RunProcess } from "./fleet/detachedSessions.ts";
import { withMachineThreads } from "./fleet/remoteT3.ts";
import {
  agentMcpBlocker,
  createMachineRunner,
  createRunnerWork,
  createT3Blocker,
  isOwnThread,
} from "./fleet/runnerWork.ts";
import { fixOperations } from "./fleet/fixOperations.ts";
import { machineOperations, type MachineOperation } from "./fleet/operations.ts";
import type { FolderRules } from "./fleet/projectFolders.ts";
import { boardPlacement, cloudPlacement, runnerPlacement } from "../sail/placement.ts";
import { runScript } from "./scriptRunner.ts";
import { runShellCommand } from "./shellCommand.ts";
import { createLoginDetector, type LoginProbes } from "./fleet/logins.ts";
import { createLoginPath, createReadinessDetector, type ReadinessProbes } from "./fleet/readiness.ts";
import { createSelfUpdater, type SelfUpdateDeps } from "./fleet/selfUpdate.ts";
import type { OutwardDeps } from "./fleet/outward.ts";
import { createRouteOpener, type TunnelDeps } from "./fleet/tunnel.ts";
import { createModelPriceService } from "./modelPrices.ts";
import { createProviderLimits, defaultProviderLimitProbes, type ProviderLimitProbes } from "./providerLimits.ts";
import { createProviders, type ProviderProbes } from "./providers.ts";
import { createReviewFallbacks, machineWorktreeOf } from "./reviewFallbacks.ts";
import { reviewTaskOperation } from "./fleet/reviewOperation.ts";
import { createCustomHandoffLauncher } from "./customHandoff.ts";
import { createSessionLaunch } from "./sessionLaunch.ts";
import { createSessionTranscriptReader } from "./sessionTranscript.ts";
import { createSettingsAsker } from "./settingsAsk.ts";
import { createT3Integration, type FetchFn, type T3ShellProject, type ThreadLink } from "./t3.ts";
import { createRunnerT3Projects } from "./fleet/t3Projects.ts";
import type { OpenSocket } from "./t3Rpc.ts";
import { spawnTerminal, systemTerminalHost, type SpawnTerminal, type TerminalHost } from "./terminal.ts";
import { inTheCloud } from "./cortex.ts";
import type { Integrations, LocalBoard, RunnerHost } from "./types.ts";
import { boardsAt, boardsHere } from "../runner/localBoards.ts";
import type { LocalBoardsReport } from "../boards/machines.ts";
import { runningServer } from "../serverFile.ts";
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
  > &
    Partial<
      Pick<
        Config,
        | "token"
        | "webDist"
        | "role"
        | "releaseUrl"
        | "hostedBy"
        | "insideCortex"
        | "besideServer"
        | "boardHome"
        | "signIn"
        | "bind"
        | "bucket"
        | "basePath"
        | "pagePath"
        | "boardRef"
      >
    > & {
      /** `<data dir>/machine-tokens.json`; null keeps the tokens in memory (an in-memory board). */
      fleetSecretsPath?: string | null;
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
  /** A store's view of the runner it is in (runner/stores.ts); none for a board. */
  runner?: RunnerScope;
}

/** Test seams: replace process spawning and network access. */
export interface IntegrationOverrides {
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
  /** Reaches the Cortex a board moves to or from (ADR 0037). */
  moveFetch?: typeof fetch;
  /** The installs of the runners on the computer a board moves from or to, read from their data dirs otherwise. */
  moveRunners?: () => string[];
  /** A Cortex's own runner, which tests have none of otherwise. */
  cortexOwnRunner?: () => string | null;
  /** What a runner says it is called on the owner's tailnet, for a server move to it (ADR 0043); none in tests. */
  tailnetName?: () => Promise<string | null>;
  /** Tests: stops a move of a project between boards at a point, as if the server died there (ADR 0040). */
  projectMoveCrash?: (point: "started" | "images" | "loaded" | "removed") => void;
  /** The ssh a cloud server's backup signs in with: a command, as git runs it. */
  backupSsh?: string;
  openSocket?: OpenSocket;
  runHeadless?: RunHeadless;
  runImport?: RunImport;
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
  /** Reaching connected machines: `ssh`, the tunnel's ports, the network and name lookups. */
  fleet?: TunnelDeps & {
    fetch?: typeof fetch;
    resolve?: (hostname: string) => Promise<string[]>;
    /** The tokens it holds for machines, for a test that pairs one by itself (a cloud server is paired with none). */
    secrets?: FleetSecrets;
    /** Check each machine's ssh login in the background with pollers off, for a test of that schedule. */
    backgroundSshChecks?: boolean;
    /** How long a machine may be quiet before it counts as disconnected, and how often that is looked at. */
    contact?: { disconnectAfterMs?: number; lookEveryMs?: number };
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
  /** The connected machine a task not held yet would run on (`taskRunsOn` unless set), for its dependents' hand-over. */
  machineFor?: (taskId: string) => string | null;
  /** The repository a folder's `origin` names, read on the spot (read by the services, see createContext). */
  readRemote?: (workspaceRoot: string) => { remote: string; remoteUrl: string } | null;
  /** A cloud server's sign-in service (read by the app, see createContext). */
  signInProvider?: SignInProvider;
  log?: Logger;
  /** Where startServer sweeps the folders dead processes' ACP runs left behind: the temp folder unless set; null skips it. */
  acpTempDir?: string | null;
}

/** Builds the git hosts (GitHub: GraphQL with a gh token) and T3 Code integrations, the review watchdog, backup and Sail. */
export function createIntegrations(deps: IntegrationDeps, overrides: IntegrationOverrides = {}): Integrations {
  // A cloud server reaches GitHub through its own app, shared by every board on it; a board elsewhere through gh
  // (ADR 0034).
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
    polledElsewhere: (taskId) => {
      if (deps.config.role === "runner") return false;
      const hold = deps.services().holds.get(taskId);
      return hold !== null && runsSail(hold.machineId) !== false;
    },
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
  /**
   * Whether a machine runs Sail for the tasks it holds. Never on Cortex, whose machines keep no copies: its own Sail runs
   * them, and sends their work there (ADR 0042).
   */
  const runsSail = (machineId: string): boolean | null => (isCortex ? false : fleet.can(machineId, "sail"));
  /** This server as a link made on it names it, on a runner. */
  const thisMachine = () => ({ id: deps.config.instanceId, name: deps.services().settings.get().machineName });
  // What this board starts on this computer reaches every board of the server over `/mcp`, so it is told which is its own.
  const ownBoardRef = () => deps.config.boardRef?.() ?? null;
  const ownT3 = createT3Integration({
    t3Home: deps.config.t3Home,
    bus: deps.bus,
    services: deps.services,
    boardRef: ownBoardRef,
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    ...(overrides.openSocket ? { openSocket: overrides.openSocket } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
    ...(isRunner ? { always: true, machine: thisMachine } : {}),
    // A board's own runner keeps its own clones and offers no Add (fleet.md#its-project-in-t3-code).
    ...(isRunner && !deps.config.hostedBy
      ? {
          // Built with the runner host below; only called once a launch is under way.
          findProject: (project: Project, projects: readonly T3ShellProject[]) =>
            runnerHost.t3Projects.findForLaunch(project, projects),
          missingProject: (project: Project) => runnerHost.t3Projects.missingSentence(project),
        }
      : {}),
  });
  // On a board, the threads of a task a machine holds are in that machine's T3 Code: everything here reaches them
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
    executor: headless,
    // Unknown until the machine has answered once: then it is taken to, as every machine on this version does. On
    // Cortex none does: its rounds are its own, and its board review runs on the task's machine (ADR 0042).
    reviewsThere: (machineId) => !isCortex && fleet.can(machineId, "runs") !== false,
    ...(isCortex
      ? {
          reviewOn: async (machineId, task, job) => {
            const carried = await remoteWork.carried(task.id, machineId);
            const answer = await remoteWork.taskless(
              machineId,
              { scope: "project", projectId: task.projectId },
              REVIEW_TASK_OPERATION,
              { carried, ...job },
            );
            return MachineReview.parse(answer);
          },
        }
      : {}),
    ...(deps.config.role === "runner"
      ? {
          worktreeOf: (task) => machineWorktreeOf(task, deps.config.instanceId),
        }
      : {}),
    ...(overrides.runHeadless ? { runHeadless: overrides.runHeadless } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  // The user's MCP servers in each CLI, read from the CLI's own list (never written), as it lists them from a folder: a
  // run's worktree, where Claude Code also loads the project's `.mcp.json`, or the temp folder for the settings page.
  // Kept a minute per provider and folder: `claude mcp list` starts every server to check it.
  const listUserMcp =
    overrides.listUserMcpServers ??
    ((provider: AgentHarness, cli: string | null, cwd = tmpdir()) =>
      listUserMcpServers(provider, { cli, cwd, userHome: deps.config.userHome }));
  const userMcpLists = new Map<string, { at: number; list: Promise<string[] | null> }>();
  const userMcpServersOf = (provider: AgentHarness, cwd: string = tmpdir()): Promise<string[] | null> => {
    const key = `${provider}\0${cwd}`;
    const now = Date.now();
    for (const [k, kept] of userMcpLists) if (now - kept.at >= 60_000) userMcpLists.delete(k);
    const kept = userMcpLists.get(key);
    if (kept) return kept.list;
    const list = listUserMcp(provider, harnessCliSetting(deps.services().settings.get(), provider), cwd);
    userMcpLists.set(key, { at: now, list });
    return list;
  };
  const importer = createIssueImporter({
    services: deps.services,
    issues: gitHostIssues(hosts),
    executor: headless,
    ...(overrides.runImport ? { runImport: overrides.runImport } : {}),
    ...(overrides.listMcpServers ? { listMcpServers: overrides.listMcpServers } : {}),
    ...(overrides.listUserMcpServers ? { listUserMcpServers: overrides.listUserMcpServers } : {}),
    userHome: deps.config.userHome,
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
  const backupSetup = createBackupSetup({
    services: deps.services,
    host: github,
    runGit: backupGit ?? defaultRunGit,
    defaultDir: deps.config.backupDefaultDir,
    instanceId: deps.config.instanceId,
    otherRemote: () => deps.server?.otherBackupRemote() ?? null,
  });
  /**
   * A moved thread's options (#234): the task's branches as its links name them, each on origin's refs so the new
   * worktree starts from what was pushed (the machine fetches first), and no worktree a machine kept from before.
   */
  const movedT3Options = (taskId: string, options: T3LaunchOptions): T3LaunchOptions =>
    withMovedT3Branches(deps.services().tasks.summary(taskId), options);
  /** Why a started task's session can't be opened again: the task has moved to another machine since (#234). */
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
    machine: (instanceId) => {
      const record = deps.services().fleet.byInstance(instanceId);
      return record ? { id: record.id, name: record.name, routes: record.routes } : null;
    },
    ...(overrides.fleet?.spawn ? { spawnSsh: overrides.fleet.spawn } : {}),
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
  });
  const sessionLaunch = createSessionLaunch({
    services: deps.services,
    host: overrides.terminalHost ?? systemTerminalHost,
    spawn: overrides.spawnTerminal ?? spawnTerminal,
    runGit: overrides.sailGit ?? defaultRunGit,
    worktreesDir: deps.config.worktreesDir,
    boardRef: ownBoardRef,
    ...(isCortex ? { detached: true } : {}),
    // A runner holds no task for another machine; a board opens the sessions of the tasks its machines hold there.
    ...(isRunner
      ? {}
      : {
          remote: () => remoteWork,
          launchTarget: (taskId: string, moveTo?: string | null) => launchOn.target(taskId, moveTo),
          moves: (taskId: string, moveTo: string) => launchOn.move(taskId, moveTo) !== null,
        }),
    ...(overrides.fleet?.spawn ? { spawnSsh: overrides.fleet.spawn } : {}),
    sessionAvailability: (machineId, harness) => {
      const machine = fleet.list().machines.find((m) => m.id === machineId);
      return machine ? cliSessionAvailability(machine, harness) : { state: "unknown", reason: null };
    },
    linked: (linkId) => {
      sessions.refresh(deps.services().links.get(linkId)).catch((error: unknown) => {
        (overrides.log ?? console).warn(`[sessions] couldn't refresh ${linkId}: ${messageOf(error)}`);
      });
    },
    ...(overrides.log ? { log: overrides.log } : {}),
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
        // Moving here: what would refuse the launch here, before the task is pulled back for it.
        else if (moveTo && launchOn.move(taskId, moveTo)) sessionLaunch.checkHere(taskId, input);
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
    inCloud: isCortex,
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
    // Only a board's own T3 Code: a runner's profiles are on its machine, and a hosted runner shares this one's.
    ...(isRunner ? {} : { t3Home: deps.config.t3Home }),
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
  const repoGate = createRepoGate();
  const localRunner =
    overrides.sailRunner ??
    createSailRunner({
      services: deps.services,
      t3,
      worktreesDir: deps.config.worktreesDir,
      gate: repoGate,
      executor: headless,
      ...(overrides.sailGit ? { runGit: overrides.sailGit } : {}),
      userMcpServers: userMcpServersOf,
      sessionLinked: refreshSession,
      // A runner has no terminal anyone sees: its board sends it terminal runs headless.
      ...(isRunner
        ? { machine: thisMachine }
        : {
            startSession: (taskId: string, input: StartSessionInput, actor: string) =>
              sessionLaunch.start(taskId, input, actor),
          }),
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
    hosted: Boolean(deps.config.hostedBy),
    // A board's own runner's agents reach it through its board's MCP, which passes their calls on (hostedForward).
    ...(deps.config.hostedBy
      ? {}
      : {
          agentMcp: async () => {
            // Beside a board, the machine's agents have one address for both: the board passes their calls on too.
            const own = await agentMcpBlocker(() => providers.current());
            const board = own === null ? null : runnerHost.localBoard();
            return board ? board.agentMcp() : own;
          },
        }),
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
  // How this runner asks its board something, and whether the board is away (its standby Orchestrate's cue).
  const bridge = createBridgeChannel({
    ...(overrides.now ? { now: overrides.now } : {}),
    cortex: () => deps.runner?.cortex() ?? null,
  });
  // A task the board picked this machine for starts only once the board says so (fleet.md#any-machine).
  const machineStarts = askGoAheadFirst(
    { services: deps.services, ask: (taskId) => bridge.request("goAhead", { taskId }) },
    stopper.runner(machineRunner),
  );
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
              runsSail,
              ...(isCortex
                ? {
                    waitOn: (taskId, machineId) => waitAfterFailure(deps.services(), fleet, taskId, machineId),
                    pick: (taskId) => pickFor(deps.services(), fleet, taskId, new Date()),
                  }
                : {}),
            },
            remoteWork.runner(stopper.runner(localRunner)),
          ).start(request, update),
      };
  // Whether the board's copy of each machine's held tasks is current after a wake: a runner holds no one else's.
  const heldFreshness = isRunner ? ALWAYS_SETTLED : createHeldFreshness(overrides.now);
  // Each project folder's `origin`, cached: Review PRs reads it on every pass for other people's PRs.
  const repoUrls = createRepoUrls(overrides.sailGit ?? defaultRunGit);
  const repositoryAddresses = createRepositoryAddresses({
    services: deps.services,
    bus: deps.bus,
    runGit: overrides.sailGit ?? defaultRunGit,
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const onBoard = boardPlacement(deps.services, runsSail, (taskId) => fleetSync.handingOver(taskId));
  const ownPlacement = isCortex
    ? cloudPlacement(onBoard, (taskId) => canTakeNow(deps.services(), fleet, taskId), {
        services: deps.services,
        pick: (taskId, roomOf) => pickFor(deps.services(), fleet, taskId, new Date(), roomOf),
        workMachine: (work, needsAgent) => workMachine(deps.services(), fleet, work, needsAgent, overrides.now?.()),
        taskWorkMachine: (taskId, needsAgent) =>
          taskWorkMachine(deps.services(), fleet, taskId, needsAgent, overrides.now?.()),
      })
    : onBoard;
  const sail = createSailEngine({
    services: deps.services,
    bus: deps.bus,
    runner,
    runGit: gateFetches(overrides.sailGit ?? defaultRunGit, repoGate),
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
    // Each candidate is one server's: a runner's Sail acts on the tasks it holds (fleet.md).
    placement: isRunner
      ? runnerPlacement(deps.services, deps.config.instanceId, bridge, () => deps.runner?.cortex() != null)
      : ownPlacement,
    reminders: !isRunner,
    freshness: heldFreshness,
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const digests = createDigestGenerator({
    services: deps.services,
    runner,
    ...(overrides.now ? { now: overrides.now } : {}),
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
  // On a server with several boards the machines are the server's: one token or credential and one connection each,
  // whichever board uses them (ADR 0038).
  const shared = deps.server?.machines;
  const fleetSecrets =
    overrides.fleet?.secrets ??
    shared?.secrets ??
    (deps.config.fleetSecretsPath ? createFleetSecrets(deps.config.fleetSecretsPath) : createMemoryFleetSecrets());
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
    secrets: fleetSecrets,
    connections,
    ownsConnections: !shared,
    ...(shared && deps.server
      ? {
          addressOn: (machine: MachineRecord) =>
            shared.addressOn(machine.instanceId, { id: deps.server!.boardId, instanceId: deps.config.instanceId }),
          localBoards: {
            get: (machineId: string) => shared.localBoardsOf(machineId),
            set: (machineId: string, report: LocalBoardsReport, at: string) =>
              shared.setLocalBoards(machineId, report, at),
          },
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
    client: createFleetClient({
      secrets: fleetSecrets,
      connections,
      board: thisBoard,
      ...(overrides.fleet?.fetch ? { fetch: overrides.fleet.fetch } : {}),
      ...(overrides.fleet?.resolve ? { resolve: overrides.fleet.resolve } : {}),
    }),
    open: createRouteOpener(overrides.fleet, connections),
    ...(overrides.fleet?.spawn ? { spawnSsh: overrides.fleet.spawn } : {}),
    // Not with pollers off (tests, the sandbox), unless a test asks for it; the card and menus still check on demand.
    backgroundSshChecks: deps.config.pollers || overrides.fleet?.backgroundSshChecks === true,
    releaseUrl: deps.config.releaseUrl ?? null,
    joinAddress: () => joinAddressOf(deps.config),
    // Runs failed while the machine couldn't be reached are read again once it is, and corrected by how their jobs
    // ended.
    onConnected: (machineId) => {
      void reattacher.correct(machineId);
      void fleetSync.handOverReplaced(machineId);
    },
    onHeard: (machineId) => contact.heard(machineId),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  remoteWork = createRemoteWork({
    services: deps.services,
    fleet,
    bringImage,
    runGit: overrides.runGit ?? defaultRunGit,
    // Built below; only called once a job has ended.
    pump: (machineId) => fleetSync.pump(machineId),
    copies: !isCortex,
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const projectChecks = createProjectChecks({
    services: deps.services,
    fleet,
    work: remoteWork,
    generator: createChecklistGenerator({
      services: deps.services,
      bus: deps.bus,
      executor: headless,
      ...(overrides.log ? { log: overrides.log } : {}),
    }),
    bus: deps.bus,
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
  const stuckStarts = createStuckStarts({
    services: deps.services,
    runsSail,
    inCloud: isCortex,
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const fleetSync = createFleetSync({
    services: deps.services,
    fleet,
    work: remoteWork,
    sail: {
      sync: (machineId) => sailSync.sync(machineId),
      observe: (machineId, held) => sailSync.observe(machineId, held),
      settled: (machineId, held) => sailSync.settled(machineId, held),
    },
    // Where a task not held yet would run (its own choice, then its project's): dependents set to the same machine
    // go with a flagged task, so the machine can start them while the board is off. A cloud server is never off, and
    // keeps each task until it starts.
    freshness: heldFreshness,
    contact,
    machineFor: overrides.machineFor ?? ((taskId) => (isCortex ? null : taskRunsOn(deps.services(), taskId).machineId)),
    // A start handed to a machine that never gets going there is the user's to hear of.
    afterRead: (machineId, result) => stuckStarts.read(machineId, result),
    copies: !isCortex,
    bus: deps.bus,
    runGit: overrides.runGit ?? defaultRunGit,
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
        inCloud: isCortex,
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
    runGit: overrides.runGit ?? defaultRunGit,
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const workInFlight = () => deps.services().sail.status().active.length + jobs.inFlight((kind) => kind !== "run");
  const folders: FolderRules = {
    // The user's home as configured (a sandbox's runner has its own), which `~` means in what they type.
    home: overrides.runnerHost?.home?.() ?? deps.config.userHome,
    // The runner's own: its data dir (its database, the old clones in `repos/`) and its worktrees.
    forbidden: [dirname(deps.config.reposDir), deps.config.worktreesDir],
    runGit: overrides.sailGit ?? defaultRunGit,
    machineName: () => deps.services().settings.get().machineName,
  };
  const runnerLogins = createLoginDetector(overrides.runnerHost?.logins, {
    machineName: () => deps.services().settings.get().machineName,
    pushTargets: () =>
      deps
        .services()
        .workingCopies.boardProjects()
        // A project with no repository has nothing to push.
        .filter(({ remoteUrl }) => remoteUrl !== null)
        // A normal runner's projects push from the folder the user chose (ADR 0019): none yet reads as not set up,
        // not as the clone it made by itself before. A board's own runner still pushes from its clones.
        .map(({ boardId, project, checkout }) => ({
          projectId: boardId,
          title: project.title,
          dir: deps.config.hostedBy ? project.workspaceRoot : checkout,
        })),
  });
  const runnerReadiness = createReadinessDetector(
    {
      enabledProviders: () =>
        deps
          .services()
          .settings.get()
          .providers.filter((p) => p.enabled)
          .map((p) => p.id),
    },
    overrides.runnerHost?.readiness,
  );
  const checkouts = createCheckouts({
    dir: deps.config.reposDir,
    machineName: () => deps.services().settings.get().machineName,
    ...(overrides.runnerHost?.clone ? { clone: overrides.runnerHost.clone } : {}),
  });
  let localBoard: () => LocalBoard | null = () => null;
  const machineWorkInFlight = () => deps.runner?.workInFlight() ?? workInFlight();
  const runnerHost: RunnerHost = {
    localBoard: () => deps.runner?.machine?.localBoard() ?? localBoard(),
    besideBoard: (board) => {
      localBoard = board;
    },
    localBoards: async () => {
      const here = deps.config.besideServer?.() ?? runnerHost.localBoard()?.boards ?? null;
      if (here) return boardsHere(here);
      // The desktop app's, which runs its own server: the service's local server waits while it does.
      const other = deps.config.boardHome ? await runningServer(deps.config.boardHome) : null;
      return other?.health.role === "board" ? boardsAt(other.url, deps.config.token ?? null) : null;
    },
    folders,
    jobs,
    release: createRunnerRelease({
      services: deps.services,
      jobs,
      runGit: overrides.sailGit ?? defaultRunGit,
      worktreesDir: deps.config.worktreesDir,
      stopper,
      threadWorktree: async (link) =>
        ownThread(link) ? ((await ownT3.threadWorkspace(link))?.worktreePath ?? null) : null,
      ...(overrides.log ? { log: overrides.log } : {}),
    }),
    takeOver: createTakeOver({
      services: deps.services,
      runGit: overrides.sailGit ?? defaultRunGit,
      hosts,
      ...(overrides.log ? { log: overrides.log } : {}),
    }),
    stopper,
    workInFlight,
    machineWorkInFlight,
    work: createRunnerWork({
      services: deps.services,
      jobs,
      runner: machineStarts,
      ensureEpicBranch: ensureEpicBranchOf,
      // The session's state follows its run, which ended without the harness's files changing.
      runEnded: refreshSession,
      runShell: overrides.runShell ?? runShellCommand,
      runScript: overrides.runScript ?? runScript,
      operations: overrides.runnerHost?.operations ?? [
        ...machineOperations({
          folders,
          checks: {
            loginPath: createLoginPath(),
            platform: process.platform,
            ...(process.env.PATHEXT ? { pathExt: process.env.PATHEXT } : {}),
            ...(process.env.ComSpec ? { comSpec: process.env.ComSpec } : {}),
          },
        }),
        ...fixOperations({ readiness: runnerReadiness, logins: runnerLogins }),
        reviewTaskOperation({
          instanceId: deps.config.instanceId,
          runHeadless: overrides.runHeadless ?? createHeadlessReviewer(headless),
          cliFor: (provider) => harnessCliSetting(deps.services().settings.get(), provider),
          threadWorkspace: (link) => ownT3.threadWorkspace(link),
        }),
      ],
      ...(deps.config.hostedBy ? { clones: checkouts } : {}),
      ...(overrides.runnerHost?.home ? { home: overrides.runnerHost.home } : {}),
      ...(overrides.log ? { log: overrides.log } : {}),
    }),
    bridge,
    checkouts,
    logins: runnerLogins,
    readiness: runnerReadiness,
    // One for the machine, the first store's: the others' calls to update come to it.
    updater:
      deps.runner?.machine?.updater ??
      createSelfUpdater({
        // The restart takes the board beside it down too, and every store's work.
        runsInFlight: () => machineWorkInFlight() + (localBoard()?.workInFlight() ?? 0),
        ...(deps.config.hostedBy || deps.config.insideCortex ? { withApp: true } : {}),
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
      // The desktop app's server has a token, and the runner it hosts has the same.
      mcpToken: () => deps.config.token ?? null,
      ...(deps.config.hostedBy ? { hosted: true } : {}),
      ...(overrides.now ? { now: () => overrides.now!().getTime() } : {}),
    }),
  };
  let started = false;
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
    stopTask: async (taskId, reason) => (await fleetSync.stopHeld(taskId)) ?? stopper.stop(taskId, reason),
    heldFreshness,
    sailSync,
    runnerHost,
    remoteWork,
    machineProjects,
    projectChecks,
    machineFixes,
    reattach: async (runs) => {
      await Promise.all(runs.map(({ run, machineId }) => reattacher.reattach(run, machineId)));
    },
    readSessionTranscript: (ref, offset) => transcripts.readSession(ref, offset),
    async linkStatus(request) {
      const [sessionsRead, threads] = await Promise.all([
        sessions.statusOf(request.sessions),
        ownT3.threadStatus(request.threads),
      ]);
      return {
        sessions: request.sessions.flatMap((ref) => {
          const snapshot = sessionsRead.get(sessionKey(ref));
          return snapshot ? [{ sessionId: ref.sessionId, snapshot }] : [];
        }),
        threads: [...(threads ?? [])].map(([threadId, snapshot]) => ({ threadId, snapshot })),
      };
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
      sail.start();
      modelPrices.start();
      // What these read and tidy is on the user's computer: T3 Code, sessions, worktrees, transcripts.
      if (!isCortex) {
        t3.start();
        reviews.start();
        sessions.start();
        worktrees.start();
        usageSweep.start();
      }
      // A runner's folders are its own clones, which the board names.
      if (deps.config.role === "board") repositoryAddresses.start();
      // A runner connects to no machines: it is one.
      if (deps.config.role !== "runner") {
        fleet.start();
        fleetSync.start();
        sailSync.start();
        projectChecks.start();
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
      repositoryAddresses.stop();
      // The machine's, which the first store stops.
      if (!deps.runner?.machine) runnerHost.updater.stop();
      // A board's read of the log held open here ends now, rather than when its wait runs out on a closed database.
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
        // A thread in a machine's T3 Code has its tokens read there, and they arrive with the task's changes.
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
        return s.tasks.setDelivery(epicId, "integration", branch, actor);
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
      return s.tasks.setDelivery(epicId, "integration", branch, actor);
    },
    testT3: () => t3.test(),
    connectT3: (value) => t3.connect(value),
    async t3LaunchOptions(taskId, handoffId, moveTo) {
      const choice = handoffId ? customHandoffs.get(handoffId).model : undefined;
      // The task's branches come from git, beside T3's options; a git failure only leaves the pinned group out.
      // A Backlog task handed to a machine when the thread starts: that machine's T3 Code, and none of the branches here.
      // A started task moved there for this thread (#234): the branches its links name, which that machine fetches.
      // Moved, here or there, the thread starts from what is pushed: the branches the links name, from origin.
      const moving = moveTo ? launchOn.move(taskId, moveTo) : null;
      if (launchOn.target(taskId, moveTo)) {
        const options = await launchOn.t3Options(taskId, choice, moveTo);
        return moving ? movedT3Options(taskId, options) : { ...options, taskBranches: [] };
      }
      // Here: this machine's own T3 Code, not the machine that holds the task (whose answer `t3` passes on).
      if (moving) return movedT3Options(taskId, await ownT3.launchOptions(taskId, choice));
      const [options, taskBranches] = await Promise.all([
        t3.launchOptions(taskId, choice),
        sessionLaunch.taskBranches(taskId).catch(() => []),
      ]);
      return { ...options, taskBranches };
    },
    t3ProjectLaunchOptions: (projectId) => t3.projectLaunchOptions(projectId),
    t3ModelCatalog: () => t3.modelCatalog(),
    startT3Thread: (taskId, input, actor) => {
      // A follow-up on finished work asks about it and writes no code, so it doesn't move the task (ADR 0020). Plan
      // with me isn't sent with a thread; the window leaves `moveTo` out for it.
      const task = deps.services().tasks.summary(taskId);
      const followUp = isFollowUpThread(task.status, input.followUp);
      const moveTo = followUp ? undefined : input.moveTo;
      // Moving here: this machine's T3 Code must be there to start it, before the task is pulled back for it.
      const checkHere = async () => {
        if (!moveTo || launchOn.target(taskId, moveTo) || !launchOn.move(taskId, moveTo)) return;
        if (!(await t3.discover()).detected) {
          throw new AppError(
            "CONFLICT",
            "T3 Code isn't running on this machine: start it, then start the thread again",
          );
        }
      };
      return launchOn.around(taskId, "t3", actor, () => t3.startThread(taskId, input, actor), checkHere, moveTo);
    },
    moveCheck: (taskId, to, kind) => launchOn.moveCheck(taskId, to, kind),
    machinePickNow: (taskId) => launchOn.pickNow(taskId),
    chooseRunOn: (taskId, runOn, actor) => launchOn.choose(taskId, runOn, actor),
    startT3ProjectThread: (projectId, input, title) => t3.startProjectThread(projectId, input, title),
    async startT3PlanningThread(projectId, { taskIds, ...input }, actor) {
      const s = deps.services();
      // Checked before the launch, so a list with a task that can't be planned starts nothing.
      const tasks = tasksToPlan(s, projectId, taskIds);
      const title = `${planningSessionLabel(tasks)}: ${s.projects.get(projectId).title}`;
      // Through the object, so tests can stand in for T3 Code here.
      const thread = await integrations.startT3ProjectThread(projectId, input, title);
      const links = tasks.map((task) => s.links.add(task.id, { t3Thread: thread }, actor));
      void t3.pollLive();
      return links;
    },
    launchT3TaskThread: (taskId, input, actor) => t3.launchTaskThread(taskId, input, actor),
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
    asLocalBoard: () => ({
      // Those a machine's own Sail has going are only shown here.
      workInFlight: () =>
        deps
          .services()
          .sail.status()
          .active.filter((run) => !run.machine).length,
      agentMcp: () => agentMcpBlocker(() => providers.current()),
    }),
    providers: (refresh, parts) => providers.status(refresh, parts),
    repairT3AntigravityLink: (input) => providers.repairT3AntigravityLink(input),
    agentModels: (refresh) => agentModels.status(refresh),
    providerLimits: (refresh) => providerLimits.read({ refresh }),
    demoProviderLimits: (list) => providerLimits.demo(list),
    userMcpServers: (provider) => userMcpServersOf(provider),
    sessionLaunchOptions: (taskId, handoffId, moveTo) =>
      sessionLaunch.options(taskId, handoffId ? customHandoffs.get(handoffId).model : undefined, moveTo),
    startCustomHandoff: (taskId, handoffId, input, actor) => customHandoffs.start(taskId, handoffId, input, actor),
    startSession: (taskId, input, actor) => startSessionThere(taskId, input, actor),
    startPlanningSession: (projectId, input, actor) => sessionLaunch.startPlanning(projectId, input, actor),
    sailPass() {
      if (started) void sail.pass();
    },
    sailPlaces: () => (isCortex ? sailPlaces(deps.services(), fleet, overrides.now?.()) : []),
    sailPlace: (work) => (isCortex ? sailPlace(deps.services(), fleet, work, overrides.now?.()) : null),
    async sailSettled() {
      await sail.pass();
      await sail.idle();
    },
    generateDigest: () => digests.generate(),
    digestsIdle: () => digests.idle(),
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
    backupSetupInfo: () => backupSetup.info(),
    createBackupRepo: (name) => backupSetup.createRepo(name),
    checkBackupRemote: (remote) => backupSetup.checkRemote(remote),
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
