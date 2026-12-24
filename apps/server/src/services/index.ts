import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  BRAND,
  CHOOSE_A_MACHINE,
  MACHINE_REMOVED,
  SAIL_RECURRING,
  automationTitleOf,
  customAutomationId,
  customAutomationKey,
  effectiveVariables,
  epicArmKey,
  type SailLimits,
  type MachineProjectState,
  type NotifyInput,
  type ServerRole,
  type T3IntegrationStatus,
  type RunMachine,
  type WorkWait,
} from "@repo/contracts";
import type { EventBus } from "../bus.ts";
import { createRunnerSailService } from "./machines/runnerSail.ts";
import type { Db } from "../db/database.ts";
import { AppError, needsRunner } from "../errors.ts";
import { createRepos } from "../db/repos/index.ts";
import { AUTOMATIONS } from "../sail/automations/index.ts";
import { createCheckRuns, customAutomation } from "../sail/custom.ts";
import { runsFromCloud } from "../sail/placement.ts";
import type { Automation } from "../sail/types.ts";
import type { OthersOnMachine } from "../sail/limits.ts";
import { defaultRunGit, type RunGit } from "../integrations/backup/backup.ts";
import { createRepoUrls } from "../integrations/git/gitRemote.ts";
import { runScript, type RunScript, type ScriptRequest, type ScriptResult } from "../integrations/scriptRunner.ts";
import { runShellCommand, type RunShell, type ShellRequest, type ShellResult } from "../integrations/shellCommand.ts";
import { createLogbookService } from "./logbook.ts";
import { createApprovalsService } from "./approvals.ts";
import { createAttentionService } from "./attention.ts";
import { createSailService } from "./sail.ts";
import { createAttachmentsService } from "./attachments.ts";
import { createImageCopiesService } from "./imageCopies.ts";
import { createGithubBotsService } from "./access/githubBots.ts";
import { createSecretsService, createServerSecretsService } from "./access/secrets.ts";
import { createBackupService } from "./backup/index.ts";
import { createBoardService } from "./board.ts";
import { createCore, type ServerData } from "./core.ts";
import { isOwner } from "./requester.ts";
import { createHoldsService } from "./machines/holds.ts";
import { createMergeClaims } from "./mergeClaims.ts";
import { createWorkingCopiesService } from "./machines/workingCopies.ts";
import { createCustomAutomationsService } from "./customAutomations.ts";
import { createAutomationRequestsService } from "./automationRequests.ts";
import { createImportsService, type ImportsModule } from "./imports.ts";
import { createLabelsService } from "./labels.ts";
import { createLinksService, type LinksModule } from "./links.ts";
import { createConnectorAccess } from "./access/connectorAccess.ts";
import { createDevicesService } from "./access/devices.ts";
import { createPasskeysService } from "./access/passkeys.ts";
import type { FailureLimit } from "./access/failureLimit.ts";
import { createJoinCodesService } from "./machines/joinCodes.ts";
import { createWorkPlacesService } from "./machines/workPlaces.ts";
import { createFleetService, shareMachineChanges } from "./machines/fleet.ts";
import { createMachineTrustService } from "./machines/machineTrust.ts";
import type { SharedMachines } from "../boards/boardMachines.ts";
import { createReplacementsService } from "./machines/replacements.ts";
import { createNotificationsService, type ResolveMatch } from "./notifications.ts";
import { createPlans, type PlansModule } from "./plans.ts";
import { createProjectsService } from "./projects.ts";
import { createRelations, type RelationsModule } from "./relations.ts";
import { createRecurringService } from "./recurring.ts";
import { createRepoPrReviewsService } from "./repoPrReviews.ts";
import { createTaskSessionsService } from "./taskSessions.ts";
import { taskRunsOn } from "./machines/runOn.ts";
import { createReviewsService } from "./reviews.ts";
import { createSettingsService } from "./settings.ts";
import { createSharedService, tellOwnSwitches } from "./shared.ts";
import { noSharedChange, type SharedChange } from "./sharedRepos.ts";
import { createSkillSyncService, type HarnessHomes } from "./skillSync.ts";
import { createSkillsService } from "./skills.ts";
import { createSocialService } from "./social.ts";
import { createStatsService } from "./stats.ts";
import { createActivityService } from "./activity.ts";
import { createProjectFoldersService } from "./machines/projectFolders.ts";
import { createUsageService, type ModelPrices, type UsageDirs } from "./usage.ts";
import { createDisconnectsService } from "./machines/disconnects.ts";
import { createMachinePicksService } from "./machines/machinePicks.ts";
import type { T3ThreadUsage } from "../integrations/usage/t3Usage.ts";
import { createSuggestionsService } from "./suggestions.ts";
import { createTemplatesService } from "./templates.ts";
import type { ProjectMoves } from "../projectMoves/index.ts";
import { createTasksService, syncEpicStatus } from "./tasks.ts";
import type { ReviewsService, Services } from "./types.ts";

export interface ServiceDeps {
  db: Db;
  bus: EventBus;
  /** Current T3 integration status, embedded in board snapshots. */
  t3Status: () => T3IntegrationStatus;
  /** Whether an unfinished PR on a host keeps a Review task from Done. Defaults to github.com only. */
  prHostHoldsTasks?: (host: string) => boolean;
  /** The built-in Sail catalogue; tests swap in their own. Custom automations are added to it. */
  automations?: readonly Automation[];
  /**
   * Runs a command or a script on the machine that holds its task; null for a task the board holds itself (or a
   * request with no task), which then runs here.
   */
  heldWork?: {
    shell(request: ShellRequest): Promise<ShellResult> | null;
    script(request: ScriptRequest): Promise<ScriptResult> | null;
    /** The machine's folder for a project, as it last said; null without one. */
    folder(machineId: string, projectId: string): string | null;
    /** Why the machine can't do work without a task in the project now; null when it can. */
    wait(machineId: string, projectId: string, needsAgent: boolean): WorkWait | null;
    /**
     * Where a run of work without a task goes now (ADR 0044): the automation's machine in the project, or the task's;
     * on Any machine, the one picked for it. With why none can take it.
     */
    runsOn(
      work: { automation: string; projectId: string; taskId: string | null },
      needsAgent: boolean,
    ): { machine: RunMachine; wait: null } | { machine: null; wait: WorkWait };
  };
  /** Runs custom automations' shell commands; tests swap in a fake. */
  runShell?: RunShell;
  /** Runs custom automations' scripts; tests swap in a fake. */
  runScript?: RunScript;
  /** Makes what runs here for a task stoppable (integrations/agents/stopTask.ts); run as they are when unset. */
  stoppable?: { shell(run: RunShell): RunShell; script(run: RunScript): RunScript };
  /** Reads each project's git history for the stats' commits; tests swap in a fake. */
  runGit?: RunGit;
  /** Where pasted images are stored: `<data dir>/attachments`; tests use a temp folder. */
  attachmentsDir: string;
  /** The clock for notifications (retention, quiet hours); tests swap in their own. */
  now?: () => Date;
  /** The monotonic clock start grants are also timed on (milliseconds); tests swap in their own. */
  mono?: () => number;
  /** The user's home folder, where global skills live; tests use a temp folder. */
  userHome: string;
  /** The server's own folders (its data dir, its worktrees), which no project may use as its folder. */
  ownFolders?: readonly string[];
  /** Each harness's folder for the board skill; defaults under `userHome`. */
  harnessHomes?: HarnessHomes;
  /** What a cloud server encrypts its own credentials with (services/access/secrets.ts); null anywhere else. */
  cookieSecret?: string | null;
  /** This board's id (instance.ts), which tasks moved away from it name; a fresh one when unset (tests). */
  instanceId?: string;
  /** Where Claude Code and Codex keep their transcripts, for token usage; tests use temp folders. */
  usageDirs?: UsageDirs;
  /** Reads a T3 thread's usage; null when T3 Code can't be asked. */
  fetchThreadUsage?: (threadId: string) => Promise<T3ThreadUsage | null>;
  /** LiteLLM's fetched prices and where prices come from; the built-in table only when unset. */
  modelPrices?: ModelPrices;
  /**
   * `runner` for a server that holds tasks for a board (fleet.md); `cortex` for a board in the cloud, with no local
   * review, ticket imports or project folders (cortex.md); a board otherwise.
   */
  role: ServerRole;
  /**
   * A project's checkout on a connected machine as it last reported it (ADR 0019), `unknown` when the machine can't
   * say. A choice of Run on is refused only for a machine known not to have it.
   */
  machineCheckout?: (machineId: string, projectId: string) => MachineProjectState;
  /** What this board shares with the others on its server; its own database's unless set (ADR 0033). */
  shared?: ServerData & {
    /** This board's id in the server's list. */
    boardId: string;
    /** Tells every board here of a new time zone. */
    zoneSet: (zone: string, moved: boolean) => void;
    /** Tells the other boards here what this one changed for all of them (ADR 0050). */
    sharedChanged: (change: SharedChange) => void;
    /** What this board is called until it is given a name; null for the computer's host name. */
    defaultMachineName: () => string | null;
    /** Why this board can't be changed, or null: it is archived. */
    readOnly: () => string | null;
    /** The server's other boards that run. */
    others?: () => Array<{ name: string; services: Services }>;
    /** Whether the server has this board alone. */
    onlyBoard?: () => boolean;
    /** The agents the other boards here have at work, which count against this one's limit too. */
    agentsElsewhere: () => number;
    /** What the other boards here have taken of a machine they share (ADR 0038). */
    otherBoardsOn?: (machineId: string, at: Date) => OthersOnMachine;
    /** The wrong join codes every board here counts together. */
    wrongCodes: FailureLimit;
    /** The server's machines, which work for every board here (ADR 0038). */
    machines?: Pick<
      SharedMachines,
      "changedOn" | "ready" | "limitsOf" | "setTotals" | "sharesSessions" | "setSharesSessions" | "canShareSessions"
    >;
    /** Moves of projects between the boards here: where a task that went is now (ADR 0040). */
    projectMoves?: () => Pick<ProjectMoves, "whereIs">;
  };
  /** On a runner with a store for each of several boards: what the other stores use of the machine (ADR 0038). */
  othersOnMachine?: (at: Date) => OthersOnMachine;
  /** The repository a folder's `origin` names, read on the spot; a runner uses it for projects made there. */
  readRemote?: (workspaceRoot: string) => { remote: string; remoteUrl: string } | null;
  /** A Cortex's: the instance id of this computer's runner inside it (ADR 0041), when it has one. */
  ownRunner?: () => string | null;
  /** A Cortex's: the id of the credential this computer's runner connects with (machineTrust.ts). */
  ownRunnerDevice?: () => string | null;
  /** Whether nobody signs in on this computer (`local` sign-in), where an agent here is the owner. */
  localSignIn?: boolean;
}

/** Builds the service layer over one database. */
export function createServices(deps: ServiceDeps): Services {
  const inCloud = deps.role === "cortex";
  const mergeClaims = createMergeClaims();
  const { shared } = deps;
  const core = createCore({
    ...deps,
    repos: createRepos(deps.db, { inCloud }),
    ...(shared
      ? { server: shared, readOnly: shared.readOnly, sharedChanged: (change) => shared.sharedChanged(change) }
      : {}),
  });
  const attachments = createAttachmentsService(core, deps.attachmentsDir, { agentPaths: !inCloud });
  const builtIn = deps.automations ?? AUTOMATIONS;
  // Recurring rules are built after the projects they belong to, and go on from now when the clock changes zone.
  let recurringClockMoved: (() => void) | null = null;
  const settings = createSettingsService(core, {
    inCloud,
    clockMoved: () => recurringClockMoved?.(),
    ...(shared ? { zoneSet: shared.zoneSet, defaultMachineName: shared.defaultMachineName } : {}),
  });
  // A runner passes what it raises and resolves to its board; bound once the working copies, which log it, exist.
  let raised: ((input: NotifyInput) => void) | null = null;
  let resolved: ((match: ResolveMatch, changed: number) => void) | null = null;
  const notifications = createNotificationsService(core, {
    raised: (input) => raised?.(input),
    resolved: (match, changed) => resolved?.(match, changed),
  });
  // Built later too; an unarchived project starts them from now.
  let restartRecurring: ((projectIds: readonly string[]) => void) | null = null;
  const readRemote = deps.readRemote ?? (() => null);
  // Whether a folder has a repository, read with git at most once a minute per folder: the Run on check asks inside a
  // write, and a process there holds the transaction open.
  const hasRemote = new Map<string, { at: number; has: boolean }>();
  const repositoryAt = (root: string): boolean => {
    const now = Date.now();
    const hit = hasRemote.get(root);
    if (hit && now - hit.at < 60_000) return hit.has;
    const has = readRemote(root) !== null;
    hasRemote.set(root, { at: now, has });
    return has;
  };
  const projects = createProjectsService(core, {
    // A project with no repository needs no folder on a machine, so no machine is known to lack it.
    checkout: (machineId, project) => {
      const state = deps.machineCheckout?.(machineId, project.id) ?? "unknown";
      if (state === "ready" || state === "unknown") return state;
      const has = project.workspaceRoot ? repositoryAt(project.workspaceRoot) : inCloud && project.repository !== null;
      return has ? state : "unknown";
    },
    byRepository: inCloud,
    onUnarchived: (id) => restartRecurring?.([id]),
    onTasksDeleted: (ids) => ids.forEach((id) => attachments.removeFilesOf(id)),
  });
  const labels = createLabelsService(core);
  const usage = createUsageService(core, {
    dirs: deps.usageDirs ?? { claudeDir: join(deps.userHome, ".claude"), codexHome: join(deps.userHome, ".codex") },
    ...(deps.fetchThreadUsage ? { fetchThread: deps.fetchThreadUsage } : {}),
    ...(deps.modelPrices ? { modelPrices: deps.modelPrices } : {}),
  });
  const templates = createTemplatesService(core, { projects });

  let plans: PlansModule | null = null;
  let links: LinksModule | null = null;
  let reviews: ReviewsService | null = null;
  let imports: ImportsModule | null = null;
  let relations: RelationsModule | null = null;
  let all: Services | null = null;
  const { role } = deps;
  const approvals = createApprovalsService(core, {
    role,
    detail: (id) => all!.tasks.detail(id),
    trustNow: (deviceId) => all!.devices.trustOf(deviceId),
    lastLowering: () => all!.devices.lastLowering(),
    lowestAfter: (deviceId, seq) => all!.devices.lowestAfter(deviceId, seq),
  });
  const workingCopies = createWorkingCopiesService(core, {
    projects,
    services: () => all!,
    logs: role === "runner",
    ...(deps.ownFolders ? { folders: { home: deps.userHome, own: deps.ownFolders } } : {}),
  });
  if (role === "runner") {
    raised = (input) => workingCopies.logNotice(input);
    resolved = (match, changed) => workingCopies.logResolve(match, changed);
  }
  const tasks = createTasksService(core, {
    ...(shared?.projectMoves ? { whereIs: (ref: string) => shared.projectMoves!().whereIs(shared.boardId, ref) } : {}),
    projects,
    plans: () => plans!,
    links: () => links!,
    reviews: () => reviews!,
    labels,
    settings,
    imports: () => imports!,
    templates,
    relations: () => relations!,
    attachments,
    usage,
    approvals: () => approvals,
  });
  relations = createRelations(core, { resolveId: (ref) => tasks.service.resolveId(ref), record: tasks.record });
  imports = createImportsService(core, { tasks: () => tasks.service, settings });
  plans = createPlans(core, { task: tasks.record, detail: (id) => tasks.service.detail(id) });
  links = createLinksService(core, {
    task: tasks.record,
    tasks: tasks.service,
    syncEpic: (epicId, actor, fx) => syncEpicStatus(core.repos, epicId, actor, fx),
    settings,
    notifications,
    polls: deps.prHostHoldsTasks ?? ((host) => host === "github.com"),
  });
  const skills = createSkillsService(core);
  reviews = createReviewsService(core, {
    task: tasks.record,
    notifications,
    skills,
    // On Cortex a task's working tree is on the machine it runs on, where its reviewer runs too (ADR 0042).
    ...(inCloud ? { local: (taskId: string) => core.repos.holds.get(taskId) !== null } : {}),
  });
  const attention = createAttentionService(core, {
    task: tasks.record,
    summary: (id) => tasks.service.summary(id),
    notifications,
  });

  const recurring = createRecurringService(core, { projects, templates, tasks: tasks.service });
  restartRecurring = (ids) => recurring.restart(ids);
  recurringClockMoved = () => recurring.clockMoved();
  const runShell = deps.runShell ?? runShellCommand;
  const runScriptFile = deps.runScript ?? runScript;
  // A custom automation's command or script for a task a machine holds runs on that machine. Either way a stop of its
  // task ends it: here its process, there the send, whose signal fences each try (fleet.md#the-dispatch-fence).
  const anyShell: RunShell = (request) => deps.heldWork?.shell(request) ?? runShell(request);
  const anyScript: RunScript = (request) => deps.heldWork?.script(request) ?? runScriptFile(request);
  const taskShell = deps.stoppable?.shell(anyShell) ?? anyShell;
  const taskScript = deps.stoppable?.script(anyScript) ?? anyScript;
  // One cache for the server's life: custom automations read each project's repository URL on every pass.
  const repoUrl = createRepoUrls(deps.runGit ?? defaultRunGit);
  const boardVariables = () => settings.get().automationVariables;
  const workPlaces = createWorkPlacesService(core);
  /** A cloud server tests a script on the machine the automation would run it on, and for the signed-in owner only. */
  const testOn = (input: { projectId: string; taskId: string | null; automationId: string | null }) => {
    if (!isOwner()) throw new AppError("NEEDS_APPROVAL", "Only the user tests a script, signed in on the board");
    const { projectId } = input;
    const automation = input.automationId ? customAutomationKey(input.automationId) : "";
    const where = deps.heldWork?.runsOn({ automation, projectId, taskId: input.taskId }, false);
    if (!where) throw new AppError("CONFLICT", "No machine can run the test");
    if (where.wait) {
      const { title, onMachine } = projects.get(projectId);
      if (onMachine && where.wait.reason === "no-machine") {
        throw new AppError("CONFLICT", `${title}: ${MACHINE_REMOVED}`);
      }
      if (where.wait.reason === "no-repository") {
        throw new AppError("CONFLICT", `${title} has no repository, so no machine can run the test`);
      }
      if (where.wait.reason === "no-machine") {
        throw new AppError("CONFLICT", `${CHOOSE_A_MACHINE} for ${title} first: the test runs there`);
      }
      throw new AppError("CONFLICT", `The test can't run now: ${where.wait.detail}`);
    }
    const { id: machineId, name: machineName } = where.machine;
    return { machineId, machineName, projectId, folder: deps.heldWork?.folder(machineId, projectId) ?? null };
  };
  const customAutomations = createCustomAutomationsService(core, {
    runScript: inCloud ? taskScript : runScriptFile,
    ...(inCloud ? { testOn } : {}),
    taskSummary: (id) => tasks.service.summary(id),
    repoUrl,
    boardVariables,
    notifications,
    builtIn: () => builtIn.map((a) => ({ key: a.key, title: a.title })),
    skills,
  });
  // Outlives the catalogue entries, which are rebuilt on every call.
  const checkRuns = createCheckRuns();
  // Read on every call, so a custom automation's edit applies from the next pass.
  const catalogue = () => [
    ...builtIn,
    ...customAutomations.list().map((c) =>
      customAutomation(c, {
        runShell: taskShell,
        runScript: taskScript,
        checkRuns,
        repoUrl,
        boardVariables,
        folderOn: (machineId, projectId) => deps.heldWork?.folder(machineId, projectId) ?? null,
        // In the cloud a check script runs on the machine its slot goes to, and waits while none can take it.
        ...(inCloud && deps.heldWork
          ? {
              checkOn: (automation: string, projectId: string, needsAgent: boolean) =>
                deps.heldWork!.runsOn({ automation, projectId, taskId: null }, needsAgent).machine,
            }
          : {}),
      }),
    ),
  ];
  // In the cloud, one that no machine would run either says so rather than standing switched on and doing nothing.
  const automations = inCloud
    ? () =>
        catalogue().map((a) =>
          runsFromCloud(a) ? a : { ...a, needsRunner: true, blocked: needsRunner(`"${a.title}"`).message },
        )
    : catalogue;

  // A project that gets the last variable an automation needs starts it afresh there, rather than acting on everything
  // that happened while the value was missing.
  const variablesNow = () =>
    new Map(
      projects.list({ includeArchived: true }).map((p) => [p.id, effectiveVariables(boardVariables(), p)] as const),
    );
  const rearmingVariables =
    <A extends unknown[], R>(write: (...args: A) => R, changes: (...args: A) => boolean) =>
    (...args: A): R => {
      if (!changes(...args)) return write(...args);
      const before = variablesNow();
      const result = write(...args);
      customAutomations.rearmWhereFilled(before, variablesNow());
      return result;
    };

  // Wrapped in place, so every service holding these objects goes through it.
  const updateProject = projects.update.bind(projects);
  const updateSettings = settings.update.bind(settings);
  projects.update = rearmingVariables(updateProject, (_id, input) => input.variables !== undefined);
  settings.update = rearmingVariables(updateSettings, (input) => input.automationVariables !== undefined);

  const devices = createDevicesService(core, {
    boardId: shared?.boardId ?? null,
    machinesShared: () => shared?.machines?.ready() ?? false,
  });
  const sharedMachines = shared?.machines;
  const fleet = createFleetService(
    core,
    sharedMachines
      ? {
          of: (machineId) => sharedMachines.sharesSessions(machineId),
          set: (machineId, on) => sharedMachines.setSharesSessions(machineId, on),
          settable: (machineId) => sharedMachines.canShareSessions(machineId),
        }
      : undefined,
  );
  const machineTrust = createMachineTrustService({
    devices,
    fleet,
    ownRunner: deps.ownRunner ?? (() => null),
    ownRunnerDevice: deps.ownRunnerDevice ?? (() => null),
    localSignIn: deps.localSignIn ?? false,
    approvals: () => approvals,
  });
  if (sharedMachines)
    shareMachineChanges(core, (machines) =>
      sharedMachines.changedOn({ id: shared.boardId, instanceId: deps.instanceId ?? "" }, machines),
    );
  const joinCodes = createJoinCodesService(core, {
    devices,
    fleet,
    ownRunner: deps.ownRunner ?? (() => null),
    ...(shared ? { wrongCodes: shared.wrongCodes } : {}),
  });
  const sail = createSailService(core, {
    automations,
    agents: !inCloud,
    ...(shared ? { agentsElsewhere: shared.agentsElsewhere } : {}),
    ...(shared?.otherBoardsOn ? { otherBoardsOn: shared.otherBoardsOn } : {}),
    ...(shared?.others
      ? { others: () => shared.others!().map(({ name, services }) => ({ name, sail: services.sail })) }
      : {}),
    ...(deps.othersOnMachine ? { othersOnMachine: deps.othersOnMachine } : {}),
    ...(sharedMachines
      ? {
          sharedLimits: {
            ready: () => sharedMachines.ready(),
            of: (machineId: string) => sharedMachines.limitsOf(machineId, shared.boardId),
            setTotals: (machineId: string, limits: SailLimits | null) => sharedMachines.setTotals(machineId, limits),
          },
        }
      : {}),
    notifications,
    services: () => all!,
    // Recurring rules keep their own schedule, and custom automations only act on what happens from now: switching
    // one on, or lifting Pause Sail, doesn't catch up.
    onEnabled: (automation, projectIds) => {
      if (automation === SAIL_RECURRING) recurring.restart(projectIds);
      const customId = customAutomationId(automation);
      if (customId) customAutomations.rearm(customId, projectIds);
    },
    onEpicOwnSetting: (automation, epicIds) => {
      const customId = customAutomationId(automation);
      if (customId) customAutomations.inheritEpicArming(customId, epicIds);
    },
    onEpicEnabled: (automation, epicIds) => {
      const customId = customAutomationId(automation);
      if (customId) customAutomations.rearm(customId, epicIds.map(epicArmKey));
    },
    plannedTasks: (projectIds) =>
      projectIds.flatMap((projectId) => tasks.service.summaries({ projectId, status: "planned" })),
    // A runner's own runs go to its board through the log; its board counts failures and pauses.
    ...(role === "runner" ? { runWritten: (run) => workingCopies.logRun(run), autoPause: false } : {}),
  });
  const automationRequests = createAutomationRequestsService(core, {
    inCloud,
    customAutomations,
    sail,
    settings,
    notifications,
    skills,
    ...(shared?.others
      ? {
          others: () => shared.others!().map(({ name, services }) => ({ name, requests: services.automationRequests })),
        }
      : {}),
  });
  all = {
    projects,
    tasks: tasks.service,
    plans: plans.service,
    links: links.service,
    settings,
    shared: createSharedService(core, {
      sail,
      customAutomations,
      automationRequests,
      skills,
      readOnly: () => (shared?.readOnly() ?? null) !== null,
    }),
    board: createBoardService(core),
    reviews,
    labels: labels.service,
    imports: imports.service,
    attachments,
    imageCopies: createImageCopiesService(core),
    secrets: createSecretsService(core, deps.cookieSecret ?? null),
    serverSecrets: createServerSecretsService(core, deps.cookieSecret ?? null),
    githubBots: createGithubBotsService(core),
    mergeClaims,
    backup: createBackupService(core, deps.attachmentsDir, {
      instanceId: deps.instanceId ?? randomUUID(),
      notifications: () => notifications,
      byRepository: inCloud,
      approvals,
      shared: () => all!.shared,
      ...(shared?.onlyBoard ? { onlyBoard: shared.onlyBoard } : {}),
      ...(shared?.projectMoves
        ? { whereIs: (ref: string) => shared.projectMoves!().whereIs(shared.boardId, ref) }
        : {}),
    }),
    templates,
    notifications,
    social: createSocialService(core, { resolveTask: (ref) => tasks.service.resolveId(ref) }),
    attention,
    devices,
    connectorAccess: createConnectorAccess(core, devices),
    passkeys: createPasskeysService(core, { rpName: BRAND.name }),
    fleet,
    machineTrust,
    workPlaces,
    joinCodes,
    holds: createHoldsService(core, {
      merging: (taskId) => mergeClaims.holder(taskId),
      approvals,
      detail: (id) => tasks.service.detail(id),
      keepRun: (run, machine) => all!.sail.keepFromMachine(run, machine),
      keepRepoPr: (reviewed, machineId) => all!.repoPrReviews.keepFromMachine(reviewed, machineId),
      notify: (input) => void notifications.notify(input),
      resolve: (match) => void notifications.resolve(match),
      endMachineRuns: (machineId, error, taskId) => void all!.sail.endMachineRuns(machineId, error, taskId),
      ...(deps.mono ? { mono: deps.mono } : {}),
    }),
    approvals,
    disconnects: createDisconnectsService(core, {
      tasks: () => all!.tasks,
    }),
    machinePicks: createMachinePicksService(core),
    replacements: createReplacementsService(core, {
      devices,
      joinCodes,
      holds: () => all!.holds,
      sail: () => all!.sail,
    }),
    workingCopies,
    runnerSail: createRunnerSailService(core),
    repoPrReviews: createRepoPrReviewsService(core, {
      notifications,
      attention,
      tasks: () => all!.tasks,
      ...(role === "runner" ? { report: (reviewed) => workingCopies.logRepoPr(reviewed) } : {}),
    }),
    taskSessions: createTaskSessionsService(core, {
      tasks: () => all!.tasks,
      projects,
      runsForTask: (taskId) => all!.sail.runsForTask(taskId, 20),
      ...(inCloud ? { machineOf: (taskId: string) => taskRunsOn(all!, taskId).machineId } : {}),
    }),
    sail,
    recurring,
    customAutomations,
    automationRequests,
    suggestions: createSuggestionsService(core, {
      settings,
      projects,
      customAutomations,
      notifications,
      skills,
      sail,
    }),
    skills,
    skillSync: createSkillSyncService(core, { userHome: deps.userHome, harnessHomes: deps.harnessHomes }),
    logbook: createLogbookService(core, {
      automationTitle: (key) => automationTitleOf(automations(), key),
      usage,
    }),
    stats: createStatsService(core, { usage }),
    activity: createActivityService(core),
    projectFolders: createProjectFoldersService(core),
    usage,
  };
  if (shared?.others) {
    tellOwnSwitches(core, sail, () => shared.sharedChanged({ ...noSharedChange(), sail: true }));
  }
  // A runner's automations are its board's, which is where a yes is given.
  if (role !== "runner") {
    core.beforeCommit(() => automationRequests.notePlaces());
    // A project moved here or away and a restored backup are written past `core.write`.
    core.bus.subscribe((event) => {
      if (event.type === "board.reset" && !shared?.readOnly()) automationRequests.notePlaces();
    });
  }
  // Trust lowered while this board was archived, or a sweep cut short, is put right as it opens (M40). An archived
  // board can't be written: it opens anew when it is restored, and is checked then.
  if (!shared?.readOnly()) approvals.recheckTrust();
  return all;
}
