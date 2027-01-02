import { dirname, join } from "node:path";
import { createUsageSweep } from "./usage/usageSweep.ts";
import { createLoopMonitor, track } from "./loopMonitor.ts";
import { createMachineReads } from "./machineReads.ts";
import { withMovedT3Branches } from "./agents/sessionLaunch.ts";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { listUserMcpServers, threadBoardName } from "./agents/userMcp.ts";
import {
  AgentHarness,
  SAIL_ACTIVE_STATUSES,
  type StoppedWork,
  StartCheckReply,
  FLEET_FENCES_PATH,
  type FenceFloors,
  type StartCheckParams,
  TaskLinksReply,
  harnessCliSetting,
  providerActive,
  taskLabel,
  epicBranchName,
  repositoryAddressOf,
  repositoryAt,
  type SailRun,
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
  taskTarget,
} from "@repo/contracts";
import { joinAddressOf } from "../http/addresses.ts";
import { createWorktreeCleanup } from "../sail/cleanup.ts";
import { assertTargetName, targetFrom } from "../services/targets.ts";
import { ensureEpicBranch, goneFromOrigin, type EpicBranch } from "../sail/epicBranch.ts";
import { createSailEngine } from "../sail/engine.ts";
import { createSailRunner } from "../sail/actions.ts";
import type { Runner } from "../sail/types.ts";
import { boardLabel } from "../boards/label.ts";
import { boardMcpUrl, boardUrlOf, forRun, type Config } from "../config.ts";
import { createAgentModels } from "./agents/agentModels.ts";
import { createAgentSessionsIntegration, sessionKey } from "./agents/agentSessions.ts";
import { createBoardAccess } from "./agents/boardAccess.ts";
import { createRepoGate, retryLockedGit } from "../sail/repoGate.ts";
import { defaultRunGit } from "./backup/backup.ts";
import { createTaskStopper } from "./agents/stopTask.ts";
import { createBucketIntegration } from "./bucket/index.ts";
import { createBucketStore } from "./bucket/s3.ts";
import { toAppError, type GitHost, type HostBranch, type RepoAt } from "./git/gitHost.ts";
import { createGitHosts, gitHostActions, gitHostIssues } from "./git/gitHosts.ts";
import { createGithubApp, githubRepositories, projectWanting } from "./git/githubApp.ts";
import { createGithubHost } from "./git/githubHost.ts";
import { createGithubLogins, ownGhStatus, type GithubLogins } from "./git/githubLogins.ts";
import { createRepoUrls } from "./git/gitRemote.ts";
import { createRunTokens } from "../mcp/runTokens.ts";
import { RUN_TOOLS_PATH, type RunToolsContext } from "../mcp/runTools.ts";
import { mergeBusy } from "./git/mergeBusy.ts";
import { createPrMerges } from "./git/prMerge.ts";
import { createPrPoller } from "./git/prPoller.ts";
import { createReleaseFinder } from "./git/releasePrs.ts";
import { messageOf } from "./util.ts";
import { mergeTaskPr } from "./git/mergeTaskPr.ts";
import { createHeadlessExecutor } from "./agents/headlessExecutor.ts";
import { createHeadlessReviewer } from "./agents/headlessReview.ts";
import { createIssueImporter } from "./issueImport.ts";
import { createTaskLauncher } from "./agents/taskLaunch.ts";
import type { MachineRecord } from "../db/repos/fleet.ts";
import { createFleetClient, readDescriptor } from "../fleet/cortex/fleetClient.ts";
import { createSeenAgents } from "../fleet/runner/share.ts";
import { createBridgeChannel } from "../fleet/runner/bridgeChannel.ts";
import { startLeaseFor, type StartLeaseDeps } from "../fleet/runner/startLease.ts";
import { createCarriedLinker } from "../fleet/runner/carriedLinks.ts";
import { createCheckouts } from "../fleet/runner/checkouts.ts";
import { createMachineContact } from "../fleet/cortex/contact.ts";
import { createMachineConnections } from "../fleet/cortex/connections.ts";
import { createFleetIntegration, type FleetIntegration } from "../fleet/cortex/index.ts";
import { ALWAYS_SETTLED, createHeldFreshness } from "../fleet/cortex/freshness.ts";
import { createFleetSync } from "../fleet/cortex/sync.ts";
import { createSailSync } from "../fleet/cortex/sailSync.ts";
import { createRunnerRelease } from "../fleet/runner/runnerRelease.ts";
import { pickerNow, pickFor } from "../fleet/cortex/picking.ts";
import { canTakeNow, handOverFirst, waitAfterFailure, whyNotTaken } from "../fleet/cortex/startOn.ts";
import { namedWorkMachine, sailPlace, sailPlaces, taskWorkMachine, workMachine } from "../fleet/cortex/workWait.ts";
import { createLaunchHandOver, noLaunchHandOver, type LaunchHandOver } from "../fleet/cortex/launchOn.ts";
import type { InFlight } from "../fleet/runner/types.ts";
import { createMachineJobs } from "../fleet/runner/jobs.ts";
import { createReattacher } from "../fleet/cortex/reattach.ts";
import { createMachineFixes } from "../fleet/cortex/fixes.ts";
import { createPlanningLaunch } from "../fleet/cortex/planningLaunch.ts";
import { createFolderProjects } from "../fleet/cortex/folderProjects.ts";
import { createMachineProjects } from "../fleet/cortex/projects.ts";
import { createProjectChecks } from "../fleet/cortex/projectChecks.ts";
import { createChecklistGenerator } from "./projectChecklist.ts";
import { createRemoteWork } from "../fleet/cortex/remoteWork.ts";
import { createMachineProviders, type MachineProvidersIntegration } from "../fleet/cortex/machineProviders.ts";
import { createRunnerInteractive } from "../fleet/runner/runnerInteractive.ts";
import { runProcess } from "../fleet/runner/detachedSessions.ts";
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
import { createLinkRepair } from "../fleet/cortex/linkRepair.ts";
import { fixOperations } from "../fleet/runner/fixOperations.ts";
import { machineOperations } from "../fleet/runner/operations.ts";
import { folderLooks } from "../fleet/runner/folderLooks.ts";
import { openProjectFolder, type FolderRules } from "../fleet/runner/projectFolders.ts";
import { whyNotStarting } from "../sail/automations/whyNotStarting.ts";
import { cloudPlacement, runnerPlacement } from "../sail/placement.ts";
import { runScript } from "./scriptRunner.ts";
import { runShellCommand } from "./shellCommand.ts";
import { createLoginDetector } from "../fleet/runner/logins.ts";
import { createKindDetector } from "../fleet/runner/machineKind.ts";
import { createLoginPath, createReadinessDetector } from "../fleet/runner/readiness.ts";
import { createSelfUpdater } from "../fleet/runner/selfUpdate.ts";
import { createRouteOpener } from "../fleet/cortex/tunnel.ts";
import { createModelPriceService } from "./usage/modelPrices.ts";
import { createProviderLimits, defaultProviderLimitProbes } from "./agents/providerLimits.ts";
import { createProviders } from "./agents/providers.ts";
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
import { boardAccessOperation } from "../fleet/runner/boardAccessOperation.ts";
import { skillOperations } from "../fleet/runner/skillOperations.ts";
import { folderOperations } from "../fleet/runner/folderOperations.ts";
import { createBoardAccesses } from "../fleet/cortex/boardAccess.ts";
import { createSkillSyncs } from "../fleet/cortex/skillSyncs.ts";
import { createCustomHandoffLauncher } from "./agents/customHandoff.ts";
import { createSessionLaunch } from "./agents/sessionLaunch.ts";
import { createSessionTranscriptReader } from "./agents/sessionTranscript.ts";
import { createSettingsAsker } from "./settingsAsk.ts";
import { createT3Integration, type T3ShellProject, type ThreadLink } from "./t3/t3.ts";
import { createRunnerT3Projects } from "../fleet/runner/t3Projects.ts";
import { systemTerminalHost } from "./terminal.ts";
import { inTheCloud } from "./cortex.ts";
import type { Integrations, RunnerHost } from "./types.ts";
import type { IntegrationDeps, IntegrationOverrides } from "./deps.ts";
import { AppError } from "../errors.ts";
import { isOwner } from "../services/requester.ts";

/** After start, so the CLI checks don't compete with the board coming up. */
const WARM_PROVIDERS_AFTER_MS = 5_000;

/** How long a stop waits for Cortex to say a carried task's links before it goes by what it has. */
const CURRENT_LINKS_WITHIN_MS = 10_000;

/**
 * What the boards of one server, or of one runner, share of its logins at git hosts, made once for all and only passed on:
 * who this computer's `gh` is signed in as (githubLogins.ts).
 */
export type SharedGitLogins = Pick<GithubLogins, "gh">;
export const createSharedGitLogins = (
  config: Pick<Config, "role" | "signIn" | "localRunner">,
  overrides: IntegrationOverrides = {},
): SharedGitLogins => ({ gh: ownGhStatus(config, overrides.runGh) });

/** Builds the git hosts and T3 Code integrations, the review watchdog and Sail. */
export function createIntegrations(deps: IntegrationDeps, overrides: IntegrationOverrides = {}): Integrations {
  // Cortex reaches GitHub through its own app, shared by every board on it (ADR 0034), and while none is connected on the
  // user's own computer through the gh there (ADR 0049); a runner through gh.
  const githubApp =
    deps.config.role === "cortex"
      ? createGithubApp({
          secrets: {
            get: (name) => deps.services().serverSecrets.get(name),
            set: (name, value) => deps.services().serverSecrets.set(name, value),
            remove: (name) => deps.services().serverSecrets.remove(name),
          },
          bots: {
            list: () => deps.services().githubBots.list(),
            remember: (login) => deps.services().githubBots.remember(login),
          },
          repositories: () => githubRepositories(deps.services().projects.list({ includeArchived: true })),
          wanting: (repo) => projectWanting(deps.services(), repo),
          ...(overrides.githubFetch ? { fetch: overrides.githubFetch } : {}),
        })
      : null;
  const githubLogins = githubApp
    ? createGithubLogins({
        app: githubApp,
        ...(deps.server?.gitLogins ?? createSharedGitLogins(deps.config, overrides)),
        ...(overrides.runGh ? { runGh: overrides.runGh } : {}),
        ...(overrides.log ? { log: overrides.log } : {}),
      })
    : null;
  const reads = deps.reads ?? createMachineReads(deps.config, overrides);
  const github = createGithubHost({
    ...(deps.runner?.gitLogins?.gh ? { ghStatus: deps.runner.gitLogins.gh } : {}),
    timers: reads.timers,
    ...(overrides.runGh ? { runGh: overrides.runGh } : {}),
    ...(overrides.githubFetch ? { fetch: overrides.githubFetch } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
    ...(githubLogins ? { login: githubLogins.inUse } : {}),
  });
  const hosts = createGitHosts([github]);
  const poller = createPrPoller({
    findReleases: createReleaseFinder({ services: deps.services, ...(overrides.log ? { log: overrides.log } : {}) }),
    services: deps.services,
    hosts,
    wakeSail: () => sail.wake(),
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
      boardMcp: () => ({ url: forRun(boardMcpUrl(deps.config)), token: deps.config.token ?? null }),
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
  // a T3 client Cortex may ship later to manage sessions from the browser. Today a message into a thread link that
  // names no machine (one brought from an old board, by the review loop or `message_task_thread`) reaches it.
  const ownT3 = createT3Integration({
    t3Home: deps.config.t3Home,
    reads: reads.t3,
    timers: reads.timers,
    bus: deps.bus,
    services: deps.services,
    boardRef: ownBoardRef,
    boardName: (instanceId, cwd) =>
      threadBoardName(instanceId, deps.config.userHome, cwd, `http://127.0.0.1:${deps.config.port}/mcp`),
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
          openFolder: (folder: string) => openProjectFolder(folder, { gate: overrides.runnerHost?.folderGate }),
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
  const { userMcpLists } = reads;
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
    reader: reads.sessions,
    timers: reads.timers,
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
    lists: reads.modelLists,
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
    checks: reads.providerChecks,
    services: deps.services,
    mcpUrl: () => `http://127.0.0.1:${deps.config.port}/mcp`,
    host: overrides.terminalHost ?? systemTerminalHost,
    userHome: deps.config.userHome,
    t3Status: () => t3.status(),
    t3Refresh: () => t3.test(),
    models: (harness, refresh) => agentModels.harness(harness, refresh),
    ...(deps.config.harnessHomes ? { harnessHomes: deps.config.harnessHomes } : {}),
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
  // For what fetches outside that queue (what the user asks for, which shouldn't wait minutes behind a T3 launch).
  const fetchingGit = retryLockedGit(overrides.sailGit ?? defaultRunGit);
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
   * On a runner, readies the branch a task goes into (its target) before work on it starts. An epic's branch the board
   * made is made again on origin, with this machine's own login, when it has since been deleted. The board makes no
   * other: with `starts` (the work starts from it), one that is gone refuses the start, as a worktree would come from
   * this clone's old copy of it, or from the wrong branch.
   */
  const readyTarget = async (task: TaskSummary, starts: boolean, stillAllowed?: () => Promise<void>): Promise<void> => {
    const root = deps.services().projects.get(task.projectId).workspaceRoot;
    const { branch, boardMade, ...target } = taskTarget(task);
    if (!branch || !root) return;
    if (boardMade) {
      // The whole of it in the queue: pushing a new branch moves origin's copy here too, and of two starts that find it
      // missing the second should find it made. The wait can outlast the start's grant (ADR 0048), or the start itself:
      // `stillAllowed` is asked once its turn comes.
      await repoGate.run(root, () => ensureEpicBranch(fetchingGit, root, branch, stillAllowed));
    } else if (starts && (await goneFromOrigin(fetchingGit, root, branch))) {
      throw new AppError(
        "CONFLICT",
        `${taskLabel(task)} can't start: ${branch}, ${targetFrom({ ...target, branch, boardMade })}, isn't on origin any more. ` +
          "Push it again, or choose another target branch",
      );
    }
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
  const looks = overrides.runnerHost?.folderLooks ?? folderLooks;
  const stopper = createTaskStopper({
    looks,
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
  // What a start lease asks through (ADR 0048), for the jobs and the interactive starts Cortex sends.
  const leaseDeps: StartLeaseDeps = {
    cortex: () => deps.runner?.cortex() ?? null,
    revoked: (taskId, fence) => deps.services().holds.revoked(taskId, fence),
    machineName: () => deps.services().settings.get().machineName,
    ...overrides.runnerHost?.startLease,
  };
  const runner: Runner = isRunner
    ? {
        async start(request, update) {
          const { taskId } = request.run;
          if (taskId) {
            const task = deps.services().tasks.summary(taskId);
            await readyTarget(task, Boolean(request.workspace?.prBase), request.stillAllowed);
          }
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
  const heldFreshness = isRunner ? ALWAYS_SETTLED : createHeldFreshness(overrides.now, () => sail.wake());
  // Each project folder's `origin`, cached: Review PRs reads it on every pass for other people's PRs.
  const repoUrls = createRepoUrls(overrides.sailGit ?? defaultRunGit);
  const cortexPlacement = () =>
    cloudPlacement((taskId) => canTakeNow(deps.services(), fleet, taskId), {
      services: deps.services,
      handingOver: (taskId) => fleetSync.handingOver(taskId),
      pick: (taskId, roomOf) => pickFor(deps.services(), fleet, taskId, new Date(), roomOf),
      workMachine: (work, needsAgent) => workMachine(deps.services(), fleet, work, needsAgent, overrides.now?.()),
      taskWorkMachine: (taskId, needsAgent, automation) =>
        taskWorkMachine(deps.services(), fleet, taskId, needsAgent, overrides.now?.(), automation),
      onMachine: (machineId, projectId, needsAgent) =>
        namedWorkMachine(deps.services(), fleet, machineId, projectId, needsAgent),
      selfHeld: () => {
        const own = deps.server?.ownRunner?.();
        // In the cloud it has no computer to hold back: what it does itself waits for its own update alone.
        if (!own) return deps.server?.updater?.()?.holds() ?? false;
        const machine = deps.services().fleet.byInstance(own);
        return machine !== null && deps.services().fleet.heldForUpdate(machine.id);
      },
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
    looks,
    services: deps.services,
    ...(overrides.sailGit ? { runGit: overrides.sailGit } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const modelPrices = createModelPriceService({
    // A runner reports the tokens it counted and Cortex prices them, so it needs no list: one is several megabytes.
    cachePath: isRunner ? null : deps.config.modelPricesPath,
    fetch: overrides.modelPricesFetch ?? ((input, init) => fetch(input, init)),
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
            ask: async ({ device, instanceId, connection }, boardId, method, params) => {
              if (boardId !== null) throw new Error(`There is no board ${boardId} on this server`);
              const machine = deps.services().fleet.byInstance(instanceId);
              if (!machine) throw new Error(`This board doesn't have ${device.name} as a machine`);
              return fleetSync.ask(machine.id, method, params, connection);
            },
            revoke: async (_device, descriptor, send) => {
              const machine = deps.services().fleet.byInstance(descriptor.instanceId);
              const fences = machine ? fleetSync.owed(machine.id) : [];
              if (fences.length === 0) return;
              const res = await send(
                FLEET_FENCES_PATH,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ fences } satisfies FenceFloors),
                },
                30_000,
              );
              if (!res.ok) throw new Error(`${descriptor.name} answered ${res.status} to the losses it is owed`);
              // Kept there now: the stops among them are told.
              if (machine) deps.services().holds.kept(machine.id, fences);
            },
            // A server with a list of boards keeps a count (boardMachines.ts); one board alone is a test's.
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
            replace: <T>(oldId: string, freshId: string, actor: string, run: () => T): T =>
              shared.replace(deps.server!.boardId, oldId, freshId, actor, run),
            agents: () => shared.agents(deps.server!.boardId),
            agentsChanged: (machineIds) => shared.agentsChanged(deps.server!.boardId, machineIds),
          },
        }
      : {}),
    ...(deps.server ? { revoked: (deviceId: string) => deps.server!.boards.credentialRevoked(deviceId) } : {}),
    client: createFleetClient({ connections }),
    open: createRouteOpener(connections),
    releaseUrl: deps.config.releaseUrl ?? null,
    joinAddress: () => joinAddressOf(deps.config),
    // Only a cloud host's image listens to the public (apps/cortex): one moved to a machine is behind its own proxy.
    cortexOn: () => (deps.config.bind === "public" ? "cloud" : "computer"),
    // Runs failed while the machine couldn't be reached are read again once it is, and corrected by how their jobs
    // ended.
    onConnected: (machineId) => {
      void reattacher.correct(machineId);
      // What its agents are, for Settings: in the background, and not while tests drive the link by hand.
      if (deps.config.pollers) machineProviders.connected(machineId);
      // The board's skills, unless it had them within the half hour.
      if (deps.config.pollers) skillSyncs.connected(machineId);
      if (deps.config.pollers) boardAccess.connected(machineId);
      // What was made there and what its agents used, for Stats and the task panels.
      if (deps.config.pollers) activityReports.connected(machineId);
      // Links a bring or a restore left with a machine this server doesn't have: this one may be it.
      if (deps.config.pollers) linkRepair.connected(machineId);
      // A project of its report that the board has no more is forgotten there.
      machineProjects.connected(machineId);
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
    ...(overrides.now ? { now: () => overrides.now!().getTime() } : {}),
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
  const boardAccess = createBoardAccesses({
    services: deps.services,
    fleet,
    work: remoteWork,
    providers: machineProviders,
    bus: deps.bus,
    ...(overrides.now ? { now: () => overrides.now!().getTime() } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  let unfollowSkills: (() => void) | null = null;
  const activityReports = createActivityReports({
    services: deps.services,
    fleet,
    work: remoteWork,
    bus: deps.bus,
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const linkRepair = createLinkRepair({
    services: deps.services,
    fleet,
    bus: deps.bus,
    ...(overrides.now ? { now: () => overrides.now!().getTime() } : {}),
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
  const folderProjects = createFolderProjects({
    services: deps.services,
    fleet,
    projects: machineProjects,
    elsewhere: (address) => {
      const { server } = deps;
      return (server?.projectMoves?.().repositoryElsewhere(server.boardId, address) ?? []).length > 0;
    },
    bus: deps.bus,
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const planning = createPlanningLaunch({
    services: deps.services,
    fleet,
    work: remoteWork,
    ...(overrides.log ? { log: overrides.log } : {}),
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
        ...(isCortex
          ? {
              picker: () => pickerNow(deps.services(), fleet, new Date()),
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
  const inFlight = (): InFlight => {
    const runs = deps.services().sail.activeCount();
    return {
      work: runs + jobs.inFlight((kind) => kind !== "run" && kind !== "project-run"),
      agents: runs + jobs.agents(),
    };
  };
  const workInFlight = () => inFlight().work;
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
    machine: deps.runner?.machine?.logins,
    looks,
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
      checks: reads.readiness,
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
    loginPath: createLoginPath(overrides.runnerHost?.readiness),
    platform: process.platform,
    ...(process.env.PATHEXT ? { pathExt: process.env.PATHEXT } : {}),
    ...(process.env.ComSpec ? { comSpec: process.env.ComSpec } : {}),
  };
  const release = createRunnerRelease({
    looks,
    services: deps.services,
    jobs,
    runGit: overrides.sailGit ?? defaultRunGit,
    worktreesDir: deps.config.worktreesDir,
    instanceId: deps.config.instanceId,
    stopper,
    ...(overrides.runnerHost?.folderGate ? { folderGate: overrides.runnerHost.folderGate } : {}),
    // Bound late: interactive work is made with the rest of the runner's host, below.
    starting: (taskId) => runnerHost.interactive.startingFor(taskId),
    threadWorktree: async (link) =>
      ownThread(link) ? ((await ownT3.threadWorkspace(link))?.worktreePath ?? null) : null,
    ...(overrides.log ? { log: overrides.log } : {}),
  });
  const runnerHost: RunnerHost = {
    seenAgents,
    folders,
    folderLooks: looks,
    jobs,
    release,
    stopper,
    workInFlight,
    machineWorkInFlight,
    inFlight,
    machineInFlight: () => deps.runner?.inFlight() ?? inFlight(),
    work: createRunnerWork({
      services: deps.services,
      jobs,
      runner: machineStarts,
      stopper,
      linker: carriedLinker,
      startCheck: async (runId) => {
        const reply = StartCheckReply.parse(await bridge.request("startCheck", { runId } satisfies StartCheckParams));
        return reply.refusal === null ? null : { why: reply.refusal, giveBack: reply.liveAgent === true };
      },
      // A task's work Cortex sent starts only under a grant it asks for over the connection open then (ADR 0048).
      leases: (job, signal) => startLeaseFor(leaseDeps, job, signal),
      readyTarget,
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
          runGit: overrides.sailGit ?? defaultRunGit,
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
        boardAccessOperation(
          createBoardAccess({
            mcpUrl: () => `http://127.0.0.1:${deps.config.port}/mcp`,
            instanceId: deps.config.instanceId,
            userHome: deps.config.userHome,
            env: () => (overrides.terminalHost ?? systemTerminalHost)().env,
            platform: () => (overrides.terminalHost ?? systemTerminalHost)().platform,
            cliFor: (provider) => harnessCliSetting(deps.services().settings.get(), provider),
            fetch: overrides.fetch ?? fetch,
            ...(overrides.boardAccessRun ? { run: overrides.boardAccessRun } : {}),
          }),
        ),
        activityReadOperation({
          runGit: overrides.sailGit ?? defaultRunGit,
          usage: { report: (input) => deps.services().usage.report(input) },
        }),
        ...folderOperations({ runGit: folders.runGit }),
      ],
      ...(overrides.runnerHost?.home ? { home: overrides.runnerHost.home } : {}),
      ...(overrides.runnerHost?.folderGate ? { folderGate: overrides.runnerHost.folderGate } : {}),
      ...(overrides.log ? { log: overrides.log } : {}),
    }),
    bridge,
    checkouts,
    logins: runnerLogins,
    readiness: runnerReadiness,
    kind: createKindDetector(overrides.runnerHost?.kind),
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
      looks,
    }),
    interactive: createRunnerInteractive({
      services: deps.services,
      // As a job's: a session or thread Cortex starts here goes under a grant too (ADR 0048).
      leases: (job) => startLeaseFor(leaseDeps, job),
      t3: ownT3,
      runGit: fetchingGit,
      worktreesDir: deps.config.worktreesDir,
      machine: thisMachine,
      readyTarget,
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
      ...(overrides.runnerHost?.folderGate ? { folderGate: overrides.runnerHost.folderGate } : {}),
      ...(overrides.now ? { now: () => overrides.now!().getTime() } : {}),
    }),
  };
  let started = false;
  /** The project's repository and the git host serving it, signed in; `what` is what they are asked for. */
  const repositoryHost = async (projectId: string, what: string): Promise<{ at: RepoAt; host: GitHost }> => {
    const project = deps.services().projects.get(projectId);
    const at = project.repository ? repositoryAt(project.repository) : null;
    if (!at) {
      throw new AppError(
        "VALIDATION",
        `${project.title} has no repository address, so there is no repository to look for ${what} in`,
      );
    }
    const host = await hosts.resolve(at.host);
    if (!host) throw new AppError("VALIDATION", `No git host this server knows serves ${at.host}`);
    return { at, host };
  };
  /** Refuses a branch the host doesn't have now, and one it can't answer for: nobody would know until work started. */
  const existingBranch = async (
    host: GitHost,
    at: RepoAt,
    branch: string,
  ): Promise<{ defaultBranch: string | null }> => {
    let found: Awaited<ReturnType<GitHost["findBranch"]>>;
    try {
      found = await host.findBranch(at, branch);
    } catch (error) {
      throw toAppError(error, `Couldn't check that ${at.repo} has a branch ${branch}: `);
    }
    if (!found.exists) {
      throw new AppError(
        "VALIDATION",
        `${at.repo} has no branch ${branch} on ${host.definition.label}. Push it first, or choose one that exists`,
      );
    }
    return { defaultBranch: found.defaultBranch };
  };
  /**
   * The epic branches made since this server started, by epic: one whose delivery wasn't set after all (another switch
   * came first) is there the next time, and the board's all the same.
   */
  const madeBranches = new Set<string>();
  /** Each epic's count of delivery switches asked for: a branch made for an earlier one sets nothing once it is done. */
  const deliverySwitches = new Map<string, number>();
  let warmTimer: NodeJS.Timeout | null = null;
  // So the first page to ask doesn't wait for them. Only the added providers: a scan starts the CLI.
  const warmProviderCaches = () => {
    const settings = deps.services().settings.get();
    const scans = AgentHarness.options
      .filter((harness) => providerActive(settings, harness))
      .map((harness) => agentModels.harness(harness));
    track("provider checks", () => Promise.all([providers.status(), ...scans])).catch((error: unknown) => {
      (overrides.log ?? console).warn(`[providers] couldn't check the providers at start: ${messageOf(error)}`);
    });
  };
  const usageSweep = createUsageSweep(() => deps.services().usage, overrides.log ?? console, {
    timers: reads.timers,
    turns: reads.usageTurns,
  });
  const loopMonitor = createLoopMonitor({ log: overrides.log ?? console });

  const integrations: Integrations = {
    t3Status: () => t3.status(),
    gitHostStatuses: () => hosts.statuses(),
    githubApp,
    checkGh: async () => (await githubLogins?.gh?.check()) ?? null,
    lookAgainAtGh: () => {
      if (!githubLogins?.gh) return;
      track("a look at gh", async () => {
        if (!(await githubLogins.lookAgain())) return;
        deps.bus.publish({ type: "integrations.changed", t3: t3.status() });
      }).catch((error: unknown) => {
        (overrides.log ?? console).warn(`[github] couldn't look at gh again: ${messageOf(error)}`);
      });
    },
    reachesRepository: (address) => {
      const at = repositoryAt(address);
      return at !== null && (hosts.forHost(at.host)?.reaches(at.host) ?? false);
    },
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
    folderProjects,
    planning,
    projectChecks,
    skillSyncs,
    boardAccess,
    machineFixes,
    activity: activityReports,
    linkRepair,
    reattach: async (runs) => {
      await Promise.all(runs.map(({ run, machineId }) => reattacher.reattach(run, machineId)));
    },
    readSessionTranscript: (ref, offset) => transcripts.readSession(ref, offset),
    async linkStatus(request) {
      await reads.linkAsks();
      const [sessionsRead, threads, found] = await Promise.all([
        sessions.statusOf(request.sessions),
        ownT3.threadStatus(request.threads),
        request.find ? sessions.found(request.sessions) : null,
      ]);
      const environmentId = threads ? ownT3.status().environmentId : null;
      const reply: LinkStatusReply = {
        sessions: request.sessions.flatMap((ref) => {
          const snapshot = sessionsRead.get(sessionKey(ref));
          return snapshot
            ? [
                {
                  sessionId: ref.sessionId,
                  harness: ref.harness,
                  snapshot,
                  ...(found ? { found: found.has(sessionKey(ref)) } : {}),
                },
              ]
            : [];
        }),
        threads: [...(threads ?? [])].map(([threadId, snapshot]) => ({ threadId, snapshot })),
        ...(environmentId ? { environmentId } : {}),
        ...(threads ? {} : { threadsUnread: true }),
      };
      // Kept for this runner's own count of its agents at work (fleet/runner/share.ts), which has no links to read.
      seenAgents.record(reply, new Date(), request.reviewing);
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
      // A runner keeps no tasks (ADR 0042), so it has no pull requests to follow.
      if (!isRunner) poller.start();
      // A runner runs no Sail of its own: Cortex decides every run and sends it as a job (ADR 0044).
      if (!isRunner) sail.start();
      if (!isRunner) modelPrices.start();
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
        folderProjects.start();
        // A skill, a machine's choice or the providers switched on changed, or a restore replaced them: the machines get the
        // new list.
        unfollowSkills = deps.bus.subscribe((event) => {
          if (event.type === "skills.changed" || event.type === "providers.changed" || event.type === "board.reset") {
            skillSyncs.changed();
          }
          // A provider was switched, or a machine said what it has: one with the CLI is connected, one that joined
          // or got it later included.
          if (event.type === "providers.changed" || event.type === "board.reset") boardAccess.changed();
          if (event.type === "machineProviders.changed") boardAccess.changed(event.machineId);
          // A sign-in comes with the machine's status.
          if (event.type === "machineProviders.changed" || event.type === "fleet.changed") boardAccess.forgetQuiet();
        });
        activityReports.start();
      }
      if (isCortex) return;
      track("provider detection", () => providers.seedFromDetection()).catch((error: unknown) => {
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
      bucket?.stop();
      sessions.stop();
      sail.stop();
      worktrees.stop();
      usageSweep.stop();
      modelPrices.stop();
      agentModels.close();
      providers.close();
      fleet.stop();
      fleetSync.stop();
      sailSync.stop();
      projectChecks.stop();
      folderProjects.stop();
      unfollowSkills?.();
      unfollowSkills = null;
      skillSyncs.stop();
      boardAccess.stop();
      activityReports.stop();
      linkRepair.stop();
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
    async checkTargetBranch(projectId, branch) {
      assertTargetName(branch);
      const { at, host } = await repositoryHost(projectId, "a target branch");
      await existingBranch(host, at, branch);
    },
    async updateProject(projectId, input) {
      const s = deps.services();
      const before = s.projects.get(projectId).repository ?? null;
      // An address that is none is refused as the change is made (services/projects.ts).
      const next = input.repository ? repositoryAddressOf(input.repository) : null;
      if (!next || next === before) {
        // Without a repository there is none to ask, and the change is refused (services/projects.ts).
        if (input.targetBranch && input.repository !== null) {
          await integrations.checkTargetBranch(projectId, input.targetBranch);
        }
        return folderProjects.update(projectId, input);
      }
      if (input.targetBranch) assertTargetName(input.targetBranch);
      const boardMade = s.tasks
        .summaries({ projectId })
        .filter((t) => t.kind === "epic" && t.status !== "done" && t.integrationBranch && !t.integrationBranchAdopted);
      const updated = await folderProjects.update(
        projectId,
        input.targetBranch ? { ...input, targetBranch: null } : input,
      );
      // Another repository, or the same one renamed: what the project's work goes into has to be there too.
      const wanted = new Map<string, string>();
      const want = (branch: string | null | undefined, whose: string) => {
        if (branch && !wanted.has(branch)) wanted.set(branch, whose);
      };
      want(input.targetBranch, "the project's target branch, which wasn't set");
      want(updated.targetBranch, "the project's target branch");
      for (const task of s.tasks.summaries({ projectId })) {
        if (task.status === "done") continue;
        if (task.kind !== "epic") want(task.targetBranch, `${taskLabel(task)}'s target branch`);
        else if (task.integrationBranchAdopted) want(task.integrationBranch, `epic ${taskLabel(task)}'s branch`);
      }
      // Whether that is the same repository renamed can't be told, so the board's own branches there may be others'.
      const disowned =
        before !== null && boardMade.length > 0
          ? `The board can't tell whether ${boardMade.map((t) => `${t.integrationBranch} (epic ${taskLabel(t)}'s)`).join(", ")} in ` +
            `${next} ${boardMade.length === 1 ? "is the branch" : "are the branches"} it made, so it treats ` +
            `${boardMade.length === 1 ? "it as one" : "them as ones"} that existed already: Fix PRs doesn't push there, and it isn't made again when it is gone. Link the pull requests of its tasks again by their new address, or the epic doesn't see them merge.`
          : null;
      if (wanted.size === 0) return { ...updated, note: [updated.note, disowned].filter(Boolean).join("\n") || null };
      const missing: string[] = [];
      let unread: string | null = null;
      try {
        const { at, host } = await repositoryHost(projectId, "its target branches");
        for (const [branch, whose] of wanted) {
          if (!(await host.findBranch(at, branch)).exists) missing.push(`${branch} (${whose})`);
          else if (branch === input.targetBranch) s.projects.update(projectId, { targetBranch: branch });
        }
      } catch (error) {
        unread =
          `The board couldn't check that ${next} has the branches this project's work goes into ` +
          `(${[...wanted].map(([branch, whose]) => `${branch}: ${whose}`).join("; ")}): ${messageOf(error)}`;
      }
      const notes = [
        updated.note,
        disowned,
        missing.length > 0
          ? `${next} has no branch ${missing.join(", nor ")}. Push it there, or choose another: no work starts from it, or merges into it, until then.`
          : null,
        unread,
      ].filter((note) => note !== null);
      return { ...s.projects.get(projectId), note: notes.length > 0 ? notes.join("\n") : null };
    },
    async targetBranches(projectId, query) {
      const { at, host } = await repositoryHost(projectId, "a target branch");
      try {
        return await host.listBranches(at, query);
      } catch (error) {
        throw toAppError(error, `Couldn't read the branches of ${at.repo}: `);
      }
    },
    async setEpicDelivery(epicId, delivery, actor, opts = {}) {
      const s = deps.services();
      const epic = s.tasks.summary(epicId);
      if (epic.kind !== "epic")
        throw new AppError("VALIDATION", `${taskLabel(epic)} isn't an epic; only epics have a delivery`);
      // The latest switch wins: one made while a branch was still being made isn't undone when that ends.
      const asked = (deliverySwitches.get(epicId) ?? 0) + 1;
      deliverySwitches.set(epicId, asked);
      const byUser = opts.byUser === true;
      const integrate = (branch: string, how: { adopted?: boolean; found?: boolean }) =>
        deliverySwitches.get(epicId) === asked
          ? s.tasks.setDelivery(epicId, "integration", branch, actor, { ...how, byUser })
          : s.tasks.detail(epicId);
      /** The board's own branch, now that it is there: `created` false when it was before this. */
      const integrateOwn = (branch: string, created: boolean) => {
        // By its repository too, which the epic or its project may have changed since.
        const key = `${epicId}\n${branch}\n${s.projects.get(s.tasks.summary(epicId).projectId).repository ?? ""}`;
        if (created) madeBranches.add(key);
        return integrate(branch, { found: !madeBranches.has(key) });
      };
      if (delivery === "main") return s.tasks.setDelivery(epicId, "main", null, actor, { byUser });
      // Already on it: nothing to make. A branch kept from an earlier switch is used again.
      const has = epic.delivery === "integration" ? epic.integrationBranch : null;
      if (has && (opts.branch === undefined || opts.branch === has)) return s.tasks.detail(epicId);
      if (has && opts.branch === null && !epic.integrationBranchAdopted) return s.tasks.detail(epicId);
      if (opts.branch) {
        assertTargetName(opts.branch);
        const { at, host } = await repositoryHost(epic.projectId, "an epic's branch");
        const { defaultBranch } = await existingBranch(host, at, opts.branch);
        if (opts.branch === defaultBranch) {
          throw new AppError(
            "VALIDATION",
            `${opts.branch} is the default branch of ${at.repo}: deliver the epic through pull requests to it instead`,
          );
        }
        const set = integrate(opts.branch, { adopted: true });
        if (set.integrationBranch !== opts.branch) return set;
        // Its pull request into the default branch is the epic's, so the epic is Done when that merges. One that can't
        // be looked for now is found when the first task merges (Merge ready PRs' ensurePr).
        try {
          const pr = await host.openPrFrom(at, opts.branch);
          if (pr && s.tasks.summary(epicId).integrationBranch === opts.branch) {
            s.links.add(epicId, { value: pr.url }, actor);
          }
        } catch (error) {
          (overrides.log ?? console).warn(
            `[epic] couldn't look for a pull request from ${opts.branch}: ${messageOf(error)}`,
          );
        }
        return s.tasks.detail(epicId);
      }
      const project = s.projects.get(epic.projectId);
      const branch = epicBranchName(epic);
      const couldnt = `Couldn't make the epic's branch ${branch}: `;
      const failed = (error: unknown) =>
        error instanceof AppError
          ? new AppError(error.code, `${couldnt}${error.message}`, error.details)
          : toAppError(error, couldnt);
      // Cortex has no folder to push from: it makes the branch on the host.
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
        let made: HostBranch;
        try {
          made = await host.ensureBranch(at, branch);
        } catch (error) {
          throw failed(error);
        }
        return integrateOwn(branch, made.created);
      }
      if (!project.workspaceRoot) {
        throw new AppError(
          "VALIDATION",
          `${project.title} has no workspace folder, so there is no repository to make the epic's branch in`,
        );
      }
      let made: EpicBranch;
      try {
        made = await ensureEpicBranch(fetchingGit, project.workspaceRoot, branch);
      } catch (error) {
        throw new AppError("VALIDATION", `${couldnt}${messageOf(error)}`);
      }
      return integrateOwn(branch, made.created);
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
    machinePicksNow: () => launchOn.picksNow(),
    whyNotStarting: (taskId) =>
      isRunner
        ? null
        : whyNotStarting(
            deps.services(),
            taskId,
            overrides.now?.() ?? new Date(),
            (id) => whyNotTaken(deps.services(), fleet, id),
            (instanceId) => {
              const machine = deps.services().fleet.byInstance(instanceId);
              return !machine || !fleet.isConnected(machine.id);
            },
          ),
    chooseRunOn: (taskId, runOn, actor, place) => launchOn.choose(taskId, runOn, actor, place),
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
    bucketStatus: () => bucket?.status() ?? null,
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
