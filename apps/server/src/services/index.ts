import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  AUTOPILOT_RECURRING,
  automationTitleOf,
  customAutomationId,
  effectiveVariables,
  epicArmKey,
  type MachineCapability,
  type MachineProjectState,
  type NotifyInput,
  type T3IntegrationStatus,
} from "@repo/contracts";
import type { EventBus } from "../bus.ts";
import { createRunnerAutopilotService } from "./runnerAutopilot.ts";
import type { Db } from "../db/database.ts";
import { createRepos } from "../db/repos/index.ts";
import { AUTOMATIONS } from "../autopilot/automations/index.ts";
import { createCheckRuns, customAutomation } from "../autopilot/custom.ts";
import type { Automation } from "../autopilot/types.ts";
import { defaultRunGit, type RunGit } from "../integrations/backup.ts";
import { createRepoUrls } from "../integrations/gitRemote.ts";
import { runScript, type RunScript, type ScriptRequest, type ScriptResult } from "../integrations/scriptRunner.ts";
import { runShellCommand, type RunShell, type ShellRequest, type ShellResult } from "../integrations/shellCommand.ts";
import { createActivityService } from "./activity.ts";
import { createAttentionService } from "./attention.ts";
import { createAutopilotService } from "./autopilot.ts";
import { createAttachmentsService } from "./attachments.ts";
import { createBackupService } from "./backup/index.ts";
import { createBoardService } from "./board.ts";
import { createCore } from "./core.ts";
import { routeHeldEdits } from "./heldEdits.ts";
import { createHeldIntentsService } from "./heldIntents.ts";
import { createHoldsService } from "./holds.ts";
import { createWorkingCopiesService } from "./workingCopies.ts";
import { createCustomAutomationsService } from "./customAutomations.ts";
import { createDigestsService } from "./digests.ts";
import { createImportsService, type ImportsModule } from "./imports.ts";
import { createLabelsService } from "./labels.ts";
import { createLinksService, type LinksModule } from "./links.ts";
import { createMachineAuthService } from "./machineAuth.ts";
import { createMachinesService } from "./machines.ts";
import { createNotificationsService, type ResolveMatch } from "./notifications.ts";
import { createPlans, type PlansModule } from "./plans.ts";
import { createProjectsService } from "./projects.ts";
import { createRelations, type RelationsModule } from "./relations.ts";
import { createRecurringService } from "./recurring.ts";
import { createRepoPrReviewsService } from "./repoPrReviews.ts";
import { createTaskSessionsService } from "./taskSessions.ts";
import { createReviewsService } from "./reviews.ts";
import { createSettingsService } from "./settings.ts";
import { createSkillSyncService, type HarnessHomes } from "./skillSync.ts";
import { createSocialService } from "./social.ts";
import { createStatsService } from "./stats.ts";
import { createUsageService, type ModelPrices, type UsageDirs } from "./usage.ts";
import type { T3ThreadUsage } from "../integrations/t3Usage.ts";
import { createSuggestionsService } from "./suggestions.ts";
import { createTemplatesService } from "./templates.ts";
import { createTasksService, syncEpicStatus } from "./tasks.ts";
import type { ReviewsService, Services } from "./types.ts";

export interface ServiceDeps {
  db: Db;
  bus: EventBus;
  /** Current T3 integration status, embedded in board snapshots. */
  t3Status: () => T3IntegrationStatus;
  /** Whether an unfinished PR on a host keeps a Review task from Done. Defaults to github.com only. */
  prHostHoldsTasks?: (host: string) => boolean;
  /** The built-in Autopilot catalogue; tests swap in their own. Custom automations are added to it. */
  automations?: readonly Automation[];
  /** Runs custom automations' shell commands; tests swap in a fake. */
  /**
   * Runs a command or a script on the machine that holds its task; null for a task the board holds itself (or a
   * request with no task), which then runs here.
   */
  heldWork?: {
    shell(request: ShellRequest): Promise<ShellResult> | null;
    script(request: ScriptRequest): Promise<ScriptResult> | null;
  };
  runShell?: RunShell;
  /** Runs custom automations' scripts; tests swap in a fake. */
  runScript?: RunScript;
  /** Reads each project's git history for the stats' commits; tests swap in a fake. */
  runGit?: RunGit;
  /** Where pasted images are stored: `<data dir>/attachments`; tests use a temp folder. */
  attachmentsDir: string;
  /** The clock for notifications (retention, quiet hours); tests swap in their own. */
  now?: () => Date;
  /** The user's home folder, where global skills live; tests use a temp folder. */
  userHome: string;
  /** Each harness's folder for the board skill; defaults under `userHome`. */
  harnessHomes?: HarnessHomes;
  /** This board's id (instance.ts), which tasks moved away from it name; a fresh one when unset (tests). */
  instanceId?: string;
  /** Where Claude Code and Codex keep their transcripts, for token usage; tests use temp folders. */
  usageDirs?: UsageDirs;
  /** Reads a T3 thread's usage; null when T3 Code can't be asked. */
  fetchThreadUsage?: (threadId: string) => Promise<T3ThreadUsage | null>;
  /** LiteLLM's fetched prices and where prices come from; the built-in table only when unset. */
  modelPrices?: ModelPrices;
  /** `runner` for a server that holds tasks for a board (remote-machines.md); a board otherwise. */
  role?: "board" | "runner";
  /** Whether a connected machine runs Autopilot for the tasks it holds (null until it has said). */
  machineRunsAutopilot?: (machineId: string) => boolean | null;
  /** Whether a connected machine said it can do `capability` (null until it has said). */
  machineCan?: (machineId: string, capability: MachineCapability) => boolean | null;
  /**
   * A project's checkout on a connected machine as it last reported it (ADR 0019), `unknown` when the machine can't
   * say. A choice of Run on is refused only for a machine known not to have it.
   */
  machineCheckout?: (machineId: string, projectId: string) => MachineProjectState;
  /** Called when an edit to a held task is queued for its machine, so it is sent at once. */
  onHeldEdit?: (machineId: string) => void;
  /** The repository a folder's `origin` names, read on the spot; a runner uses it for projects made there. */
  readRemote?: (workspaceRoot: string) => { remote: string; remoteUrl: string } | null;
}

/** Builds the service layer over one database. */
export function createServices(deps: ServiceDeps): Services {
  const core = createCore({ ...deps, repos: createRepos(deps.db) });
  const attachments = createAttachmentsService(core, deps.attachmentsDir);
  const builtIn = deps.automations ?? AUTOMATIONS;
  const settings = createSettingsService(core);
  // A runner passes what it raises and resolves to its board; bound once the working copies, which log it, exist.
  let raised: ((input: NotifyInput) => void) | null = null;
  let resolved: ((match: ResolveMatch, changed: number) => void) | null = null;
  const notifications = createNotificationsService(core, {
    raised: (input) => raised?.(input),
    resolved: (match, changed) => resolved?.(match, changed),
  });
  // Recurring rules are built after the projects they belong to; an unarchived project starts them from now.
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
      return project.workspaceRoot && repositoryAt(project.workspaceRoot) ? state : "unknown";
    },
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
  const role = deps.role ?? "board";
  const workingCopies = createWorkingCopiesService(core, {
    projects,
    services: () => all!,
    readRemote,
    logs: role === "runner",
    usageOf: (taskId) => usage.copyOf(taskId),
  });
  if (role === "runner") {
    raised = (input) => workingCopies.logNotice(input);
    resolved = (match, changed) => workingCopies.logResolve(match, changed);
  }
  const tasks = createTasksService(core, {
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
    // A task made on a runner takes a number the board gave out, or the machine's own prefixed one.
    ...(role === "runner" ? { numbering: () => workingCopies.nextNumber() } : {}),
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
  reviews = createReviewsService(core, { task: tasks.record, notifications });
  const attention = createAttentionService(core, {
    task: tasks.record,
    summary: (id) => tasks.service.summary(id),
    notifications,
  });

  const recurring = createRecurringService(core, { projects, templates, tasks: tasks.service });
  restartRecurring = (ids) => recurring.restart(ids);
  const runShell = deps.runShell ?? runShellCommand;
  const runScriptFile = deps.runScript ?? runScript;
  // A custom automation's command or script for a task a machine holds runs on that machine.
  const taskShell: RunShell = (request) => deps.heldWork?.shell(request) ?? runShell(request);
  const taskScript: RunScript = (request) => deps.heldWork?.script(request) ?? runScriptFile(request);
  // One cache for the server's life: custom automations read each project's repository URL on every pass.
  const repoUrl = createRepoUrls(deps.runGit ?? defaultRunGit);
  const boardVariables = () => settings.get().automationVariables;
  const customAutomations = createCustomAutomationsService(core, {
    runScript: runScriptFile,
    taskSummary: (id) => tasks.service.summary(id),
    repoUrl,
    boardVariables,
    notifications,
    builtIn: () => builtIn.map((a) => ({ key: a.key, title: a.title })),
  });
  // Outlives the catalogue entries, which are rebuilt on every call.
  const checkRuns = createCheckRuns();
  // Read on every call, so a custom automation's edit applies from the next pass.
  const automations = () => [
    ...builtIn,
    ...customAutomations
      .list()
      .map((c) =>
        customAutomation(c, { runShell: taskShell, runScript: taskScript, checkRuns, repoUrl, boardVariables }),
      ),
  ];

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

  all = {
    projects,
    tasks: tasks.service,
    plans: plans.service,
    links: links.service,
    settings,
    board: createBoardService(core),
    reviews,
    labels: labels.service,
    imports: imports.service,
    attachments,
    backup: createBackupService(core, deps.attachmentsDir, {
      instanceId: deps.instanceId ?? randomUUID(),
      notifications: () => notifications,
    }),
    templates,
    notifications,
    social: createSocialService(core, { resolveTask: (ref) => tasks.service.resolveId(ref) }),
    attention,
    machineAuth: createMachineAuthService(core),
    machines: createMachinesService(core),
    holds: createHoldsService(core, {
      projects,
      detail: (id) => tasks.service.detail(id),
      keepUsage: (machineId, taskId, rows) => usage.keepFromMachine(machineId, taskId, rows),
      keepRun: (run, machine) => all!.autopilot.keepFromMachine(run, machine),
      notify: (input) => void notifications.notify(input),
      resolve: (match) => void notifications.resolve(match),
      endMachineRuns: (machineId, error) => void all!.autopilot.endMachineRuns(machineId, error),
      automationTitle: (key) => automationTitleOf(automations(), key),
      takeBackRequests: (taskId, machineId, opts) => all!.taskSessions.takeBack(taskId, machineId, opts),
    }),
    heldIntents: createHeldIntentsService(core, () => all!),
    workingCopies,
    runnerAutopilot: createRunnerAutopilotService(core, { logRun: (run) => workingCopies.logRun(run) }),
    repoPrReviews: createRepoPrReviewsService(core, { notifications }),
    taskSessions: createTaskSessionsService(core, {
      tasks: () => all!.tasks,
      projects,
      runsForTask: (taskId) => all!.autopilot.runsForTask(taskId, 20),
      // As boardPlacement: a machine whose answer is unknown counts as running Autopilot itself.
      holder: (taskId) => {
        const hold = all!.holds.get(taskId);
        if (!hold || (deps.machineRunsAutopilot?.(hold.machineId) ?? null) === false) return null;
        const name = all!.machines.list().find((m) => m.id === hold.machineId)?.name ?? "a connected machine";
        return { id: hold.machineId, name };
      },
      ...(deps.machineCan ? { machineCan: deps.machineCan } : {}),
    }),
    autopilot: createAutopilotService(core, {
      automations,
      notifications,
      services: () => all!,
      // Recurring rules keep their own schedule, and custom automations only act on what happens from now: switching
      // one on, or lifting Pause all, doesn't catch up.
      onEnabled: (automation, projectIds) => {
        if (automation === AUTOPILOT_RECURRING) recurring.restart(projectIds);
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
    }),
    recurring,
    customAutomations,
    suggestions: createSuggestionsService(core, {
      settings,
      projects,
      customAutomations,
      notifications,
      userHome: deps.userHome,
    }),
    skillSync: createSkillSyncService(core, { userHome: deps.userHome, harnessHomes: deps.harnessHomes }),
    activity: createActivityService(core, {
      automationTitle: (key) => automationTitleOf(automations(), key),
      usage,
    }),
    stats: createStatsService(core, { runGit: deps.runGit ?? defaultRunGit, usage }),
    usage,
    digests: createDigestsService(core, {
      notifications,
      automationTitle: (key) => automationTitleOf(automations(), key),
    }),
  };
  // Last, so every wrapper above is inside it: an edit to a held task is queued for its machine whoever makes it.
  routeHeldEdits(core, all, {
    role,
    onQueued: (machineId) => deps.onHeldEdit?.(machineId),
    ...(deps.machineRunsAutopilot ? { runsAutopilot: deps.machineRunsAutopilot } : {}),
    ...(deps.machineCan ? { machineCan: deps.machineCan } : {}),
  });
  return all;
}
