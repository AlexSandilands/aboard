import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  SAIL_START_PLANNED,
  AGENT_HARNESSES,
  agentAtWorkOn,
  PLAN_DEPTHS,
  type HandoffMode,
  type PlanDepth,
  taskLabel,
  deliveryHintApplies,
  DueDate,
  activeProviderIds,
  AgentHarness,
  type AppSettings,
  type CallToolReply,
  ExplicitModel,
  INHERIT,
  MAX_PR_REVIEWERS,
  type ModelChoice,
  type TaskPrReviewers,
  TaskOperationId,
  type TaskOperationModelsInput,
  MODEL_TIERS,
  ModelTier,
  PlanInput,
  parsePlanMarkdown,
  selfLinkLookups,
  SUGGESTED_MODEL_REASON_MAX,
  TargetBranchName,
  type Project,
  type TaskDetail,
  type LogbookEntry,
  type TaskSummary,
  codeBranch,
  checkFlags,
  CheckWithUser,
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

// ── Shared input fields ──────────────────────────────────────────────────

export const projectFields = {
  projectId: z
    .string()
    .optional()
    .describe("Project id. Usually omit it and pass workspacePath or repository, as the server's instructions say."),
  workspacePath: z
    .string()
    .optional()
    .describe(
      "Absolute path of the repo/workspace you are working in (your cwd). Identifies the project when you call through " +
        "the runner on your machine. A path inside a git worktree finds the main checkout's project. Cortex itself reads " +
        "no folders and refuses it alone: pass repository there.",
    ),
  repository: z
    .string()
    .optional()
    .describe(
      "The project's repository: its git remote (git remote get-url origin) or host/owner/repo. Identifies the " +
        "project when you call Cortex directly, which reads no folders; there a folder with no git remote is named by " +
        "workspacePath through the runner on the machine it is on, or by projectId. Through a runner, workspacePath is " +
        "enough: the runner reads the folder's remote for you.",
    ),
};

export const generalField = z
  .boolean()
  .optional()
  .describe(
    "File the task in the General project instead: for work that belongs to no code project (a document to " +
      "update, something to review). Use it instead of workspacePath, repository and projectId, never with them.",
  );

export const taskField = z
  .string()
  .min(1)
  .describe(
    'Task reference: "#42", "42", or the task uuid. An older task may have a machine\'s prefix, "#E7": pass it as written.',
  );

export const epicField = z
  .string()
  .min(1)
  .describe('The epic this task belongs to: "#12", "12" or its uuid. It must be in the same project.');

export const blockedByField = z
  .array(z.string().min(1))
  .describe(
    'Tasks that must be Done before this one is ready: "#42", "42" or uuids. They may be in other ' +
      "projects; a relation that would make a cycle is refused.",
  );

export const actorField = z
  .string()
  .optional()
  .describe("Who is acting, shown in the Logbook. Defaults to your MCP client name.");

export const labelsField = z
  .array(z.string().min(1))
  .describe(
    'Short type labels such as "ui", "backend", "server", "docs", "bug" or "tech-debt". Lowercased and deduped; ' +
      "reuse labels already on the board (board_overview lists them) rather than inventing near-duplicates.",
  );

export const suggestedModelField = z
  .object({
    tier: ModelTier.describe(MODEL_TIERS.map((t) => `${t.value}: ${t.description}`).join(" ")),
    reason: z
      .string()
      .max(SUGGESTED_MODEL_REASON_MAX)
      .optional()
      .describe("One short sentence on why, e.g. 'Mechanical rename across 3 files'."),
  })
  .describe(
    "The model tier you suggest for implementing this task, judged by its complexity and risk. The user maps each " +
      "tier to a model, so the session that picks the task up starts on (or is reminded to switch to) that model.",
  );

export const sailField = z
  .enum(["default", "on", "off"])
  .describe(
    "Whether Sail may start this task by itself once it is planned. on: flag it. default and off: it is never " +
      "started automatically. Set it only when the user has said so; ask first, never on your own. Flagging approves " +
      'nothing: a task that says "Approval: needed" then waits in one list with the others, at the top of Needs ' +
      "attention on the board, and starts once the user has said yes, there or to their connector. Flag every task they " +
      "named, then tell them to look there, or record their yes with approve_task if you have that tool. You can't change Sail's own settings.",
  );

export const autoMergeField = z
  .enum(["default", "on", "off"])
  .describe(
    "The older form of checkWithUser: pass that instead. on is never; default and off let it merge only when the user does.",
  );

export const checkWithUserField = CheckWithUser.describe(
  "When the task checks with the user. never: its pull request may be merged into its target branch without them once it " +
    "is reviewed and green, by merge_task_pr or by Sail's Merge ready PRs (which merges into the default branch only where " +
    "the user has also switched on its Into main). before_merge, the default: the user looks at the pull request and " +
    "merges it. mockup_first: the agent makes a mockup, stops until the user picks a version, then builds it in the same " +
    "session, and the user merges it. Whatever it says, a task whose epic has its own branch merges into that without the user, so " +
    'there only mockup_first changes anything. never signs off what PR reviewers have asked the user to settle so far ("Needs a person: …") only when the user sets it on the board or through the app they talk to: set by a coding agent, those still wait for them. The user changing it from never takes their sign-offs back. ' +
    "Not for an epic or a manual task. Set it only when the user has said so; ask first, never on your own.",
);

/** The task's stored flags for a tool's `checkWithUser`, or the `autoMerge` that skills installed before it name. */
export function checkValue(args: {
  checkWithUser?: CheckWithUser | undefined;
  autoMerge?: z.infer<typeof autoMergeField> | undefined;
}): { autoMerge?: boolean | null; mockupFirst?: boolean } {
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

export const targetBranchField = TargetBranchName.describe(
  "The branch the task starts from and its pull request goes into, when that isn't where its epic or its project already " +
    "sends it (get_task's Delivery or Target line says where that is; without one it is the repository's default branch). It must exist on the git host: the board makes none for a task. Set it when " +
    "the user names one, or while planning when the work belongs on a branch that already exists; it isn't for the task's own new " +
    "branch, nor for another open task's (use blockedBy). Once the task has started only the user can change it, on the board.",
);

export const deliveryBranchField = TargetBranchName.describe(
  "With delivery integration: a branch that already exists to deliver the epic through, instead of one the board " +
    "makes. The tasks start from it and go into it. The board uses it as it is and never deletes it. Not the default branch. Set it only when the user has named it.",
);

export const dueDateField = DueDate.describe(
  "The due date as YYYY-MM-DD, with no time or timezone. Set it only when the user gives you a date; never invent one. " +
    "Pass null on update_task to clear it.",
);

export const priorityField = z
  .boolean()
  .describe(
    "True marks the task as priority: it shows in a lane above every project on the board, and Sail starts it " +
      "before other planned tasks. False takes it out. Set it only when the user has asked for it; never on your own.",
  );

export const manualField = z
  .boolean()
  .describe(
    "True makes a manual task: a to-do for a person (a call to make, something to sign off), not code. It needs no " +
      "plan, and agents and Sail leave it alone: no hand-off, session or review, no Sail flag and no " +
      "checkWithUser. It can still block code tasks. False makes it a code task again.",
  );

export const deliveryField = z
  .enum(["main", "integration"])
  .describe(
    "How the epic's tasks are delivered. main: each task opens a pull request to its project's target branch, the " +
      "default branch unless the user set another, and the user merges it. integration: the board makes the branch epic/<number>-<slug> on origin, or uses the one deliveryBranch names; the tasks start from it " +
      "and open their pull requests against it, Sail merges each one there once it is reviewed and green, and " +
      "the user merges the epic's own pull request into the default branch; the epic stays in Review after its " +
      "tasks are done until that branch has merged. Either way a task with a targetBranch of its own goes there instead. Set it only after the user has chosen; " +
      "ask first, never on your own. Once one of its tasks has started only the user changes where they go, and " +
      "back to main isn't possible.",
  );

export const reviewModelField = z
  .string()
  .trim()
  .min(1)
  .describe(
    "The model that reviews this task's changes, for both the reviewer subagent and the board's own reviewer: a tier " +
      "(light, standard or deep, which the user maps to a model), the id of one of the user's custom models, or a " +
      'model on one provider as provider:model (e.g. "claude-code:claude-opus-5-5", "codex:gpt-5.5"). null follows ' +
      "the project's setting, then the board's. Set it only when the user has asked for it; never on your own.",
  );

export const prReviewersField = z
  .union([z.number().int().min(1).max(MAX_PR_REVIEWERS), z.array(reviewModelField).min(1).max(MAX_PR_REVIEWERS)])
  .describe(
    "How many independent reviewers Sail's Review PRs runs on this task's pull requests: a number takes that " +
      "many of the reviewers the user set up for Review PRs, in their order; a list of models (each a tier, a custom " +
      "model's id, or provider:model) runs exactly those. Each reviewer posts its own review, and fixes wait for all " +
      "of them. null follows Review PRs' own setting. Set it only when the user has asked for it; never on your own.",
  );

const operationModelArg = (what: string) =>
  reviewModelField.nullable().optional().describe(`${what} null follows the automation's, then the board's setting.`);

export const operationModelsField = z
  // Strict, so a misspelt or unsupported operation is refused rather than quietly dropped.
  .strictObject({
    taskRun: operationModelArg("Start planned tasks: the run that implements the task."),
    prFix: operationModelArg("Fix PRs: runs that address review feedback and failing CI on its pull request."),
    customTask: operationModelArg("The user's own automations that act on this task."),
  })
  .describe(
    "The model Sail runs this task's work on, per operation: each a tier (light, standard or deep), the id of " +
      "one of the user's custom models, or provider:model. Operations left out stay as they are; null for the whole " +
      "field clears them all. A provider:model always runs headless on that provider's CLI, never in T3 Code; a tier " +
      "or custom model runs where the automation's runner says. Setting one replaces a T3 Code pick made in the task " +
      "panel. Set it only when the user has asked for it; never on your own.",
  );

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
export const sailValue = (choice: z.infer<typeof sailField>): boolean | null =>
  choice === "default" ? null : choice === "on";

export const t3ThreadField = z
  .object({
    environmentId: z.string().min(1).describe("From the T3 tool t3_environment_read."),
    threadId: z
      .string()
      .min(1)
      .describe(`The thread's id, from ${selfLinkLookups("t3-code")}.`),
  })
  .describe(
    "The T3 Code thread doing this work, so the user can jump back to it from the board. Simpler: pass the bare thread " +
      "id, which needs no environmentId and which the board checks.",
  );

/** `t3ThreadField` for an agent calling Cortex itself, which can't tell its thread or look up a bare id: another thread. */
export const t3ThreadFieldOnCortex = z
  .object({
    environmentId: z.string().min(1).describe("The T3 Code environment the thread is in."),
    threadId: z.string().min(1).describe("The thread's id."),
  })
  .describe(
    "A T3 Code thread to link, by its environment and id. Not your own: this server can't tell which is yours.",
  );

export const planPhasesField = z
  .array(
    z.object({
      id: z.string().optional().describe("Existing phase id (from get_task) to keep it."),
      title: z.string().min(1),
      steps: z.array(
        z.object({
          id: z.string().optional().describe("Existing step id (from get_task) to keep its status/notes."),
          title: z.string().min(1).describe("Concrete, verifiable action, e.g. 'Add migration for links table'."),
          notes: z.string().optional(),
          status: z.enum(["todo", "in_progress", "done", "blocked", "skipped"]).optional(),
        }),
      ),
    }),
  )
  .describe("Ordered phases, each with 3-8 concrete, verifiable steps.");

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

/** What a tool's text says in place of linking the agent's own session or thread, for an agent calling Cortex itself. */
export const NO_SELF_LINK_ON_CORTEX =
  "Don't link your own session or T3 thread here: this server can't tell which one is yours. Link it through the " +
  "runner on your machine, if you have one.";

/** What a tool's text says in place of attaching screenshots by path, for an agent calling Cortex itself. */
export const NO_IMAGE_PATHS_ON_CORTEX =
  "This server reads no files, so `images` answers NEEDS_RUNNER here: put screenshots in the PR's description instead.";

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
 * A connected app (`connector`) is never given either tool (LEFT_OUT_OF_CONNECTOR).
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

/** How deep a planning prompt goes, on the two tools that give one. */
export const planDepthField = z
  .enum(PLAN_DEPTHS)
  .optional()
  .describe(
    "For mode plan, which it implies: with_user (default) asks the user and agrees the plan with them; quick has the " +
      "agent decide what it can by itself, save the plan and stop, asking only what is really the user's to decide. Pass quick only when the user wants that.",
  );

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
export function taskResult(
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
): CallToolResult {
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
  return textResult(`${headline}\n\n${body}`);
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

/** Added to the description and plan context fields, the long texts the task window shows (skill: Writing descriptions). */
export const RICH_MARKDOWN_HINT =
  "Headings, tables and > [!NOTE] alerts render; use them where the text is long enough to need them.";

export const planInputFields = {
  phases: planPhasesField.optional(),
  markdown: z
    .string()
    .optional()
    .describe(
      "Alternative to phases: a markdown plan. '## Heading' = phase, '- [ ] item' = step ([x] done, [~] in progress, [!] blocked, [-] skipped); nested lines become step notes.",
    ),
  context: z
    .string()
    .optional()
    .describe(`Markdown: approach, key decisions, constraints. Shown above the plan. ${RICH_MARKDOWN_HINT}`),
  suggestedModel: suggestedModelField.optional(),
};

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
