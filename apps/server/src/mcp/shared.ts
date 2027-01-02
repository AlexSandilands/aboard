import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  SAIL_START_PLANNED,
  AGENT_HARNESSES,
  agentAtWorkOn,
  type HandoffMode,
  type PlanDepth,
  taskLabel,
  deliveryHintApplies,
  activeProviderIds,
  AgentHarness,
  type AppSettings,
  type CallToolReply,
  ExplicitModel,
  INHERIT,
  type ModelChoice,
  type TaskPrReviewers,
  TaskOperationId,
  type TaskOperationModelsInput,
  ModelTier,
  PlanInput,
  parsePlanMarkdown,
  type Project,
  type TaskDetail,
  type LogbookEntry,
  type TaskSummary,
  codeBranch,
  checkFlags,
  type CheckWithUser,
} from "@repo/contracts";
import { currentRequester } from "../services/requester.ts";
import { machineLine } from "./machineNames.ts";
import { deliveryHint, harnessOfClient, renderTaskShort, type ChildLogbook } from "./format.ts";
import { fixPrsTrustedBots } from "../sail/automations/fixPrs.ts";
import type { AppContext } from "../app.ts";
import { boardUrlOf } from "../config.ts";
import { AppError } from "../errors.ts";
import type { GitTop, ProjectRef, Services } from "../services/types.ts";

/** What every tool module gets: the service layer plus actor resolution for this request. */
export interface ToolContext {
  services: Services;
  ctx: AppContext;
  /** Explicit `actor` arg wins, then the MCP client name, then "agent". */
  actor: (explicit?: string) => string;
  /** The MCP client's name (from initialize, else the User-Agent), to tailor hints to the harness. */
  client: () => string | undefined;
  /** The machine whose agent made the call, when a runner passed it on (createMachineToolCaller). */
  forMachine?: string;
  /**
   * On a Cortex, the machine whose agent made the call, which keeps no copies and passes every call on (ADR 0042): what
   * it says of its own files and sessions is its, and the image files the call names by path came with it.
   */
  passedOn?: PassedOnCall;
  /**
   * A run held to one machine's Sail runs and sessions (by its id on the board): board_logbook lists only the Sail runs
   * on it, its PR review rounds and its usage, and no stalls; get_task, list_tasks, board_overview and epic_overview
   * leave other machines' Sail runs out of Logbooks and needs-attention flags (`machineScoped`); and
   * get_session_transcript reads only sessions that ran there (`BoardSlice.machineId`). Nothing else is limited: notes,
   * finished tasks, local review rounds, a task's usage line, attention requests and session links still show.
   */
  onlyMachine?: string;
  /**
   * A Sail run's board slice (runTools.ts): its agent works for an automation the user turned on, so it needs no opt-in
   * of its own to start or message threads (agentT3Threads).
   */
  fromRun?: boolean;
  /**
   * An agent on a machine whose agents may pass on the owner's yes is offered approve_task (ADR 0056): on the machine as
   * Cortex last told it, on Cortex as the machine says. The connector needs none of it.
   */
  approves?: boolean;
  /** The request calls a tool rather than asking what there is: one that isn't listed answers it all the same. */
  calling?: boolean;
  /** The server has several boards, and the caller reaches them all. */
  severalBoards?: boolean;
  /** An app connected at one board's own address, which gets nothing that is about the whole server. */
  oneBoard?: boolean;
}

/** A call a runner of a Cortex passed on from one of its agents. */
export interface PassedOnCall {
  /** The machine's id on this board, its instance id and its name. */
  machineId: string;
  instanceId: string;
  name: string;
  /** The image files the call names by path on the machine, as the machine read them. */
  files: ReadonlyArray<{ path: string; filename: string; mime: string; bytes: Uint8Array }>;
  /** For `link`: the terminal the machine found for the session, which the agent's arguments can't say. */
  tmux?: string;
  /** For `link`: the machine started the thread to plan several tasks, which the agent's arguments can't say either. */
  planning?: boolean;
  /** The git remote the machine read for each folder the arguments name, by folder; not the agent's `repository`. */
  origins?: Readonly<Record<string, string>>;
  /**
   * The agent's MCP client name, as the machine read it. The call reaches Cortex as the machine's, so `client()` names
   * no agent here: this says which harness to ask to link its session (harnessOfClient).
   */
  client?: string;
  /** The machine offers this agent approve_task, and its credential allows it now (ADR 0056): it is told how to use it. */
  mayApprove?: boolean;
}

/** Whether the caller can record the user's yes with approve_task: the connector, or an agent on a machine they let. */
export const canApprove = (passedOn: PassedOnCall | undefined): boolean =>
  isConnector() || passedOn?.mayApprove === true;

/** The machine a call was passed on from, and what it read of the folders it names. */
export type CallerMachine = Pick<PassedOnCall, "machineId" | "origins">;

/**
 * "Board: …" for a reply about a task: which board it is on, seen from the agent reading it
 * (docs/features/mcp.md#connector-names): Cortex, with the board's name when the server has several. An agent on a
 * machine that passes its calls on (ADR 0042) is told where they go.
 */
export function boardWhere(tc: Pick<ToolContext, "ctx" | "forMachine">): string {
  const { ctx } = tc;
  const named = ctx.server?.boards.several() ? `, "${ctx.server.name()}"` : "";
  return tc.forMachine ? `Board: Cortex${named}, which ${tc.forMachine} passes your calls to` : `Board: Cortex${named}`;
}

export type ToolRegistrar = (server: McpServer, tc: ToolContext) => void;

// ── Arguments ────────────────────────────────────────────────────────────

/** A flag as a tool takes it. */
type FlagChoice = "default" | "on" | "off";

/** The task's stored flags for a tool's `checkWithUser`, or the `autoMerge` that skills installed before it name. */
export function checkValue(args: { checkWithUser?: CheckWithUser | undefined; autoMerge?: FlagChoice | undefined }): {
  autoMerge?: boolean | null;
  mockupFirst?: boolean;
} {
  const { checkWithUser, autoMerge } = args;
  if (checkWithUser === undefined) return autoMerge === undefined ? {} : { autoMerge: sailValue(autoMerge) };
  if (autoMerge !== undefined && (autoMerge === "on") !== (checkWithUser === "never")) {
    throw new AppError(
      "VALIDATION",
      `checkWithUser: "${checkWithUser}" and autoMerge: "${autoMerge}" say different things. Pass only checkWithUser.`,
    );
  }
  return checkFlags(checkWithUser);
}

/**
 * The change a tool's `operationModels` argument makes, each model read as `reviewModelValue` reads it. A model set
 * this way names no place: a provider's runs headless, any other where the automation's runner says (effectiveRunner).
 * A T3 Code pick is made in the task panel.
 */
export const operationModelsValue = (
  value: Partial<Record<TaskOperationId, string | null>> | null,
  settings: Pick<AppSettings, "modelProfiles" | "providers">,
): TaskOperationModelsInput | null => {
  if (value === null) return null;
  const out: TaskOperationModelsInput = {};
  for (const op of TaskOperationId.options) {
    const choice = value[op];
    if (choice === undefined) continue;
    const model = reviewModelValue(choice, settings);
    out[op] = model === null ? null : { model };
  }
  return out;
};

/** The stored reviewers for a tool's `prReviewers` argument: a count, or the models (as `reviewModelValue` reads them). */
export const prReviewersValue = (
  value: number | string[] | null,
  settings: Pick<AppSettings, "modelProfiles" | "providers">,
): TaskPrReviewers | null => {
  if (value === null) return null;
  if (typeof value === "number") return { count: value };
  return { models: value.map((choice) => reviewModelValue(choice, settings) ?? INHERIT) };
};

/**
 * The stored reviewer model for a tool's `reviewModel` argument: a tier, a custom model's id, or `provider:model`. A
 * bare model id is refused, with the added providers to put in front of it: which provider runs it can't be guessed.
 */
export const reviewModelValue = (
  choice: string | null,
  settings: Pick<AppSettings, "modelProfiles" | "providers">,
): ModelChoice | null => {
  if (choice === null) return null;
  const tier = ModelTier.safeParse(choice);
  if (tier.success) return { tier: tier.data };
  if (settings.modelProfiles.some((p) => p.id === choice)) return { profile: choice };
  const at = choice.indexOf(":");
  const provider = AgentHarness.safeParse(at > 0 ? choice.slice(0, at) : "");
  if (provider.success) {
    const parsed = ExplicitModel.safeParse({ provider: provider.data, model: choice.slice(at + 1) });
    if (!parsed.success) throw new AppError("VALIDATION", `"${choice.slice(at + 1)}" isn't a model id.`);
    return parsed.data;
  }
  const added = activeProviderIds(settings);
  const hint =
    added.length > 0
      ? ` For a model, name its provider: ${added.map((id) => `"${id}:${choice}"`).join(" or ")}.`
      : " For a model, name its provider as provider:model; the user has no CLI provider switched on in Settings → Providers.";
  throw new AppError(
    "VALIDATION",
    `"${choice}" is neither a tier (light, standard, deep) nor one of the user's custom models.${hint}`,
  );
};

/** The task's stored flag (null is Default) for a tool's `sail` or `autoMerge` argument. */
export const sailValue = (choice: FlagChoice): boolean | null => (choice === "default" ? null : choice === "on");

// ── Results ──────────────────────────────────────────────────────────────

/**
 * Text only, on purpose: some clients (Claude Code) show `structuredContent` instead of the text when both are
 * present, which hid task titles, plans and Logbook from agents. Everything an agent needs goes in the text.
 */
export function textResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

export function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** Runs a tool body, mapping AppError to "CODE: message" and hiding anything else's internals. */
export async function run(
  body: () => CallToolResult | Promise<CallToolResult>,
  hints?: Partial<Record<AppError["code"], string>>,
): Promise<CallToolResult> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof AppError) {
      const hint = hints?.[error.code];
      return errorResult(`${error.code}: ${error.message}${hint ? `\n${hint}` : ""}`);
    }
    if (error instanceof z.ZodError) {
      return errorResult(
        `VALIDATION: ${error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`,
      );
    }
    console.error("[mcp] tool failed", error);
    return errorResult(`INTERNAL: ${error instanceof Error ? error.message : "unexpected error"}`);
  }
}

// ── Resolution helpers ───────────────────────────────────────────────────

export interface ProjectRefArgs {
  projectId?: string | undefined;
  workspacePath?: string | undefined;
  repository?: string | undefined;
}

/** What a tool that adds a task takes to name its project: a path, repository or id, or `general`. */
export interface WritingProjectArgs extends ProjectRefArgs {
  general?: boolean | undefined;
}

export function hasProjectRef(args: ProjectRefArgs): boolean {
  return Boolean(args.projectId || args.workspacePath || args.repository);
}

/**
 * The project the arguments name. `caller` is the machine a passed-on call came from (ToolContext's `passedOn`): on a
 * board in the cloud it and the folder name a project with no repository (cortex.md#projects-by-machine-and-folder).
 */
export function projectRef(args: ProjectRefArgs, caller?: CallerMachine): ProjectRef {
  const origin = args.workspacePath ? caller?.origins?.[args.workspacePath] : undefined;
  return {
    ...(args.projectId ? { projectId: args.projectId } : {}),
    ...(args.workspacePath ? { workspacePath: args.workspacePath } : {}),
    ...(args.repository ? { repository: args.repository } : {}),
    ...(args.workspacePath && caller ? { machineId: caller.machineId } : {}),
    ...(args.workspacePath && caller && origin ? { origin } : {}),
  };
}

/** The machine a call was passed on from, which says where its folders are. */
export const callerMachine = (tc: Pick<ToolContext, "passedOn">): CallerMachine | undefined => tc.passedOn;

/**
 * Whether the agent reading a tool's text calls Cortex itself, not through its machine's runner (which lists its own
 * tools) or a Sail run's slice. Cortex reads no files and can't tell which session is the caller's, so text that tells
 * an agent to pass a path or link itself says what to do instead there.
 */
export const directOnCortex = (tc: Pick<ToolContext, "ctx" | "fromRun">): boolean =>
  tc.ctx.config.role === "cortex" && !tc.fromRun;

/**
 * Whether the caller is offered get_task_image: whoever get_task gives only an image's address, which an app's network
 * may not reach. An agent on a machine gets each image as a file instead.
 */
export const offersTaskImage = (tc: Pick<ToolContext, "ctx" | "fromRun" | "passedOn">): boolean =>
  directOnCortex(tc) && !tc.passedOn;

/** What the caller named the project by, for a result that says there is none. */
export const projectRefText = (args: ProjectRefArgs): string =>
  args.projectId ?? args.workspacePath ?? args.repository ?? "";

export function requireProjectRef(args: ProjectRefArgs): void {
  if (!hasProjectRef(args)) {
    throw new AppError("VALIDATION", "Pass workspacePath (your cwd), repository or projectId to identify the project.");
  }
}

/** For the tools that take `general`: a path, repository or id, or `general: true`, never both and never neither. */
export function requireWritingProject(args: WritingProjectArgs): void {
  if (args.general) {
    if (hasProjectRef(args)) {
      throw new AppError(
        "VALIDATION",
        "Pass general: true instead of workspacePath, repository or projectId, not with them.",
      );
    }
    return;
  }
  // Not defaulting to General: a task that belongs to a repo shouldn't land there because the path was left out.
  if (!hasProjectRef(args)) {
    throw new AppError(
      "VALIDATION",
      "Pass workspacePath (your cwd), repository or projectId to identify the project, or general: true for work that " +
        "belongs to no code project.",
    );
  }
}

/**
 * The project a new task goes to: General, or the one the path, repository or id names, made if the board doesn't know it.
 * `created` says it was just made, so the result can say so (see `newProjectNotice`).
 */
export function writingProject(
  services: Services,
  args: WritingProjectArgs,
  caller?: CallerMachine,
): { project: Project; created: boolean } {
  return args.general
    ? { project: services.projects.general(), created: false }
    : services.projects.resolveOrCreate(projectRef(args, caller));
}

/** Where a project is, as a result names it: its folder, its repository, or its folder on a machine. */
export const projectPlace = (project: Project): string =>
  project.workspaceRoot ??
  project.repository ??
  (project.onMachine ? `${project.onMachine.folder} on its machine` : "no folder");

/**
 * Leads a result whose call made a new project. A success that quietly filed tasks into a stray lane (a copy of a
 * repo the board already tracks, say) is easy to read past, so it comes first and says how to undo it.
 */
export function newProjectNotice(project: Project, created: boolean, what: string): string {
  if (!created) return "";
  return (
    `Created a NEW project ${project.title} at ${projectPlace(project)}. If ${what} belongs to a ` +
    "project the board already has, move it with update_task(moveToProjectId) and tell the user the new project " +
    "can be deleted.\n\n"
  );
}

/** Read-only lookup: an unknown project is "no tasks yet", not an error. */
/** `gitTop`: git's answer for the folder `args` name, when it was asked already. */
export function findProject(services: Services, args: ProjectRefArgs, caller?: CallerMachine, gitTop?: GitTop) {
  try {
    return services.projects.resolve(
      { ...projectRef(args, caller), ...(gitTop ? { gitTop } : {}) },
      { autoCreate: false },
    );
  } catch (error) {
    if (error instanceof AppError && error.code === "NOT_FOUND") return null;
    throw error;
  }
}

/**
 * The tasks as a run limited to one machine's runs (`onlyMachine`) may see them: without other machines' Sail runs,
 * neither their Logbook entries (a `sail_run` entry names its run) nor their needs-attention flag, which falls back to
 * the latest flagged run on its own machine, if any. An epic's tasks are limited the same way. Unchanged without
 * `machineId`.
 */
export function machineScoped<T extends TaskSummary>(
  services: Services,
  tasks: readonly T[],
  machineId: string | undefined,
): T[] {
  if (!machineId || tasks.length === 0) return [...tasks];
  const scope = services.sail.onMachine(machineId);
  const details: TaskDetail[] = tasks.flatMap((t) => (isDetail(t) ? [t] : []));
  const all: TaskSummary[] = [...tasks, ...details.flatMap((t) => t.children)];
  const flagged = all.some((t) => t.attention.some((a) => a.kind === "sail"))
    ? scope.attention(all.map((t) => t.id))
    : new Map<string, string>();
  const own = scope.runs(details.flatMap((t) => t.events.flatMap((e) => sailRunOf(e) ?? [])));
  const limitFlag = <S extends TaskSummary>(task: S): S => {
    const message = flagged.get(task.id);
    const attention = task.attention.flatMap((a) =>
      a.kind !== "sail" ? [a] : message ? [{ ...a, message, fingerprint: message }] : [],
    );
    return { ...task, attention };
  };
  return tasks.map((task) => {
    const limited = limitFlag(task);
    if (!isDetail(limited)) return limited;
    limited.events = limited.events.filter((e) => {
      const runId = sailRunOf(e);
      return e.type !== "sail_run" || (runId !== null && own.has(runId));
    });
    limited.children = limited.children.map(limitFlag);
    return limited;
  });
}

const isDetail = (task: TaskSummary): task is TaskDetail => "events" in task && "children" in task;

/** The run a `sail_run` Logbook entry is about; null for any other entry, or one that doesn't say. */
const sailRunOf = (entry: LogbookEntry): string | null =>
  entry.type === "sail_run" && typeof entry.payload.runId === "string" ? entry.payload.runId : null;

/** Each child's newest Logbook entry, for an epic's overview; limited to one machine's Sail runs with `machineId`. */
export function childLogbook(services: Services, epic: TaskDetail, machineId?: string): ChildLogbook {
  const entries = new Map<string, LogbookEntry>();
  for (const child of epic.children) {
    const [detail] = machineScoped(services, [services.tasks.detail(child.id)], machineId);
    const newest = detail!.events.reduce<LogbookEntry | null>(
      (latest, e) => (!latest || e.id > latest.id ? e : latest),
      null,
    );
    if (newest) entries.set(child.id, newest);
  }
  return entries;
}

/** Whether the caller's credential is the user's connector: the one that may pass on their approval. */
export const isConnector = (): boolean => currentRequester()?.kind === "connector";

/** Where the user opens the board: this server when it serves the built web app, else the Vite dev server. */
export function boardUrl(ctx: AppContext): string {
  return boardUrlOf(ctx.config);
}

/** The user's opt-in to start_task_thread and message_task_thread (agentT3Threads), which a Sail run doesn't need. */
export const NOT_LET =
  "The user hasn't let agents start or message T3 Code threads and sessions (Settings → Providers: Let agents start " +
  "threads)";

/** Whether this caller may start or message a task's agent (start_task_thread, message_task_thread). */
export const agentsMayStart = (tc: Pick<ToolContext, "services" | "fromRun">): boolean =>
  Boolean(tc.fromRun) || tc.services.settings.get().agentT3Threads;

/**
 * Why the caller may not start or message a thread on `machine` from a Cortex, or null (M3, ADR 0030: only the owner
 * starts a thread). The owner may, as may a Sail run's agent (`fromRun`), an agent of this
 * computer's runner under `local` sign-in, and an agent of a Trusted or Full machine in that same machine's T3 Code
 * or tmux. An app's credential made by hand (`client`), and an agent of a machine at Ask or of another machine, may not.
 * A connected app (`connector`) may message one, on the owner's spoken yes, and is offered no tool that starts one.
 */
export function threadCallerRefusal(
  fromRun: boolean | undefined,
  machine: { id: string; name: string } | null,
): string | null {
  const by = currentRequester();
  if (fromRun || !by || by.kind === "owner" || by.kind === "connector" || by.kind === "board") return null;
  if (by.kind === "client") {
    return "Only the user and agents on machines they trust start or message threads, not an app added by hand";
  }
  const level = by.trust?.level ?? "ask";
  if (level === "self") return null;
  if (level === "ask") {
    return `${by.name ?? "This machine"} is at Ask: only the user, or an agent on a machine they trust, starts or messages threads`;
  }
  if (machine?.id !== by.id) {
    return `That thread is on ${machine?.name ?? "no machine"}, not ${by.name ?? "this machine"}: an agent starts or messages threads on its own machine only`;
  }
  return null;
}

/** The mode a call asks for: a depth without a mode asks for a plan, and one with another mode means nothing. */
export function askedMode(args: { mode?: HandoffMode | undefined; planDepth?: PlanDepth | undefined }) {
  if (!args.planDepth) return args.mode;
  if (args.mode && args.mode !== "plan") {
    throw new AppError("VALIDATION", `planDepth is for mode plan, not ${args.mode}`);
  }
  return "plan" as const;
}

/**
 * Why start_task_thread refuses a task in this mode before looking for a machine, or null: it isn't approved, it waits
 * on blockers, or an agent is at work on it. epic_overview asks the same, so it never offers a start the tool refuses.
 */
export function startRefusal(
  services: Services,
  task: TaskSummary,
  mode: HandoffMode,
): { code: "NEEDS_APPROVAL" | "CONFLICT"; message: string } | null {
  try {
    services.approvals.assertApproved(task.id);
  } catch (error) {
    if (error instanceof AppError) return { code: "NEEDS_APPROVAL", message: error.message };
    throw error;
  }
  // Like Start planned: a task waiting on unfinished blockers would build on work that isn't there yet.
  if (task.blocked && mode === "work") {
    const by = task.blockedBy
      .filter((b) => b.status !== "done")
      .map((b) => taskLabel(b))
      .join(", ");
    return {
      code: "CONFLICT",
      message: `${taskLabel(task)} is blocked by ${by}, which aren't Done yet. Start it once they are.`,
    };
  }
  // A follow-up only asks about finished work, so it may run beside the agent that did it.
  const busy = mode === "followup" ? null : agentAtWorkOn(task);
  if (!busy) return null;
  const state = busy.snapshot
    ? busy.kind === "t3_thread"
      ? `${busy.snapshot.title} (${busy.snapshot.status})`
      : `a ${AGENT_HARNESSES[busy.ref.harness].label} session (${busy.snapshot.status})`
    : "just started";
  const ref = `"${taskLabel(task)}"`;
  return {
    code: "CONFLICT",
    message:
      `${taskLabel(task)} already has an agent at work on it: ${state}. ` +
      (busy.kind === "t3_thread"
        ? `Send it a message with message_task_thread(${ref}, ...) instead.`
        : `Leave it an add_note on the task instead, which it reads on its next get_task.`),
  };
}

export function safeProject(services: Services, id: string): Project | undefined {
  try {
    return services.projects.get(id);
  } catch {
    return undefined;
  }
}

/** Whether Start planned tasks is on for a task, from the board, its project or its epic. False while it isn't registered. */
function startPlannedOn(services: Services, projectId: string, epicId: string | null): boolean {
  const automation = services.sail.automations().find((a) => a.key === SAIL_START_PLANNED);
  return automation !== undefined && services.sail.resolve(automation, projectId, epicId).enabled;
}

/**
 * The question to put to the user about an epic's delivery (deliveryHint), when deliveryHintApplies to it: nobody chose
 * one yet and its tasks look like they build on each other. Null otherwise, for a task with no epic, and while the
 * server can't reach the project's repository, where it would make the integration branch the question offers.
 */
export function epicDeliveryHint(ctx: AppContext, epicId: string | null): string | null {
  if (!epicId) return null;
  const { services } = ctx;
  const epic = services.tasks.summary(epicId);
  if (epic.kind !== "epic") return null;
  const repository = services.projects.get(epic.projectId).repository;
  if (!repository || !ctx.integrations.reachesRepository(repository)) return null;
  const children = services.tasks.summaries({ projectId: epic.projectId }).filter((t) => t.parent?.id === epic.id);
  return deliveryHintApplies(epic, children) ? deliveryHint(epic) : null;
}

/**
 * Mutating tools answer with a one-line confirmation plus the task's new state. `planningHints` adds the
 * "Missing labels", "Suggested model", "Missing screen capture step", "Missing step for the user's pick" and (when Start planned tasks is on) "Sail flag"
 * nudges; only the planning moments (set_plan, create_task) ask for them, so they aren't noise elsewhere. Every result
 * carries the "Plan progress" nudges; `closing` (the move to Done) adds the open-steps one, which get_task never shows
 * for a task that is already Done.
 *
 * What concerns the agent's own session, thread and files (Missing links' self-link hints, "Link your work", the screen
 * capture step) is only for a call a runner passed on (`passedOn`): its agent is on a machine, where the board opens a
 * linked session or thread and the runner reads the screenshots it names. An agent calling Cortex itself has neither.
 */
export function taskResultText(
  ctx: AppContext,
  taskId: string,
  headline: string,
  opts: {
    planningHints?: boolean;
    closing?: boolean;
    deliveryHint?: boolean;
    /** The call a runner passed on, when it was one (ToolContext's `passedOn`). */
    passedOn?: PassedOnCall | undefined;
    captureHint?: boolean;
    /** Asks for the step at which the user picks, when a Mockup first task's plan has none; set_plan always does. */
    pickHint?: boolean;
    /** The caller starts on the task: says what a Mockup first one asks of its agent. */
    working?: boolean;
    /** The caller is starting work: the result says how to link its own session or thread, by this label. */
    selfLink?: string;
  } = {},
): string {
  const { services } = ctx;
  const task = services.tasks.detail(taskId);
  const project = safeProject(services, task.projectId);
  const progress = { now: Date.now(), ...(opts.closing ? { closing: true } : {}) };
  const { ticketSystems } = services.settings.get();
  const trustedBots = fixPrsTrustedBots(services, task);
  const autoReview = services.reviews.effectiveAutoReview(task.id);
  // Planning one of an epic's tasks is when its shape shows, so set_plan and create_task ask about the epic too.
  const delivery =
    opts.deliveryHint || opts.planningHints
      ? epicDeliveryHint(ctx, task.kind === "epic" ? task.id : (task.parent?.id ?? null))
      : null;
  const { passedOn } = opts;
  const own = passedOn
    ? opts.selfLink
      ? { selfLink: { harness: harnessOfClient(passedOn.client), label: opts.selfLink } }
      : {}
    : { selfLinkHints: false };
  const shared = { ...own, machineLine: machineLine(ctx, task), canApprove: canApprove(passedOn) };
  const body = opts.planningHints
    ? renderTaskShort(task, project, {
        ...shared,
        labelsInUse: services.labels.usage(),
        modelHint: true,
        captureHint: Boolean(passedOn),
        pickHint: true,
        sailHint: startPlannedOn(services, task.projectId, task.parent?.id ?? null),
        deliveryHint: delivery,
        progress,
        autoReview,
        ticketSystems,
        trustedBots,
      })
    : renderTaskShort(task, project, {
        ...shared,
        progress,
        autoReview,
        deliveryHint: delivery,
        ticketSystems,
        trustedBots,
        ...(opts.captureHint && passedOn ? { captureHint: true } : {}),
        pickHint: opts.pickHint ?? false,
        working: opts.working ?? false,
      });
  return `${headline}\n\n${body}`;
}

/** set_plan / create_task accept a structured plan or markdown; returns null when neither was given. */
export function planFromArgs(args: {
  phases?: PlanInput["phases"] | undefined;
  markdown?: string | undefined;
  context?: string | undefined;
  suggestedModel?: PlanInput["suggestedModel"];
}): PlanInput | null {
  if (args.phases && args.markdown) {
    throw new AppError("VALIDATION", "Pass either phases or markdown, not both.");
  }
  let plan: PlanInput | null = null;
  if (args.phases) {
    plan = PlanInput.parse({ phases: args.phases });
  } else if (args.markdown) {
    plan = parsePlanMarkdown(args.markdown);
    if (!plan) {
      throw new AppError(
        "VALIDATION",
        "No steps found in the markdown plan. Use '## Phase title' headings with '- [ ] step' list items under them.",
      );
    }
  }
  if (!plan) return null;
  const context = args.context ?? plan.context;
  return {
    ...plan,
    ...(context !== undefined ? { context } : {}),
    ...(args.suggestedModel !== undefined ? { suggestedModel: args.suggestedModel } : {}),
  };
}

/** The branch a Done task's code is on while it isn't on the default one (contracts' `codeBranch`), for a follow-up. */
export function codeBranchOf(services: Services, task: TaskSummary): string | null {
  let epic: TaskSummary | null = null;
  try {
    if (task.parent) epic = services.tasks.summary(task.parent.id);
  } catch {
    // An epic gone meanwhile has no branch to tell of.
  }
  return codeBranch(task, epic, services.projects.get(task.projectId).repository);
}

/** What a tool called through one of this server's MCP endpoints answered, as a machine is sent it. */
export async function toolReply(res: Response): Promise<CallToolReply> {
  const body = (await res.json().catch(() => null)) as {
    result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
    error?: { message?: string };
  } | null;
  if (!body?.result)
    return { text: `INTERNAL: ${body?.error?.message ?? `the board answered ${res.status}`}`, isError: true };
  const text = (body.result.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
  return { text, isError: body.result.isError === true };
}
