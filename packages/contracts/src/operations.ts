import { z } from "zod";
import { AGENT_HARNESSES, AgentHarness } from "./providers/agentSessions.ts";
import {
  customProfile,
  describeChoice,
  describeRunModel,
  INHERIT,
  type ModelChoice,
  ModelChoice as ModelChoiceSchema,
  type ModelSettings,
  profileCliEffort,
  profileCliModel,
  resolveTaskModel,
  sameModelChoice,
  type RunModel,
  type RunModelSource,
  type RunProfile,
  tierProfile,
} from "./providers/modelProfiles.ts";
import {
  type CliEffort,
  cliEffortFor,
  modelTierDescription,
  modelNamesItsEffort,
  modelTierLabel,
  type SuggestedModel,
} from "./providers/modelTiers.ts";
import { BRAND } from "./brand.ts";
import { SAIL_IMPROVE_TITLE } from "./improveSkill.ts";
import { OFFERED_HARNESSES, type ProviderId, providersOn, type ProviderSetting } from "./providers/providers.ts";
import { userMcpServers } from "./toolRules.ts";
import { T3ModelBinding } from "./providers/t3Launch.ts";

// Every operation that runs a model, what each needs from the provider that runs it, and the one resolver that picks
// the model and the provider (docs/features/sail.md#models, ADR 0012). No provider or model is a default anywhere:
// an operation's default is a tier or inherit, and a tier runs on whichever capable provider the user added.

// ── What a headless CLI can be held to ───────────────────────────────────

/** What a harness's headless CLI can be held to, beyond doing work in a folder. */
export const DriverCapability = z.enum([
  /** A JSON schema the final answer must match. */
  "outputSchema",
  /**
   * A read-only run held apart from the user's setup: it can't write or reach the network, and gets none of the
   * user's MCP servers or the checkout's settings. For input the user trusts (a task's diff, a PR review).
   */
  "readOnly",
  /**
   * The lockdown for agents that read untrusted text: `readOnly`, plus file reads confined to the working folder and
   * no shell beyond exact commands (and a board-only MCP config).
   */
  "untrusted",
  /** A run with no tools at all (`access: "none"`). */
  "noTools",
  /**
   * The user's own MCP servers, as they set them up in this CLI, with the run held to the tools its rules name
   * (`tools`, `deniedTools`, as `mcp__<server>__<tool>`): a ticket import's, a custom automation's. Only a provider
   * that has the server runs these (mcpProviderOf); the board never installs one anywhere.
   */
  "userMcp",
  /** A spending cap per run. */
  "budget",
  /** The board gives the session its id before the run starts; otherwise the CLI reports it. */
  "presetSessionId",
  /**
   * The board's run tools: the CLI can be pointed at one MCP server, the run's `/mcp/run` endpoint, with no other
   * (docs/decisions/0013-board-served-run-tools.md).
   */
  "runTools",
]);
export type DriverCapability = z.infer<typeof DriverCapability>;

/**
 * How far a headless CLI can be held to a capability: fully (`true`), not at all (`false`), or in part (`relaxed`),
 * with the sentence a user reads about what could go wrong. A relaxed capability counts like a full one: the provider
 * runs the operation, and the note goes on its Providers entry and on every run that needs it (ADR 0022).
 */
export type CapabilityGrade = boolean | { relaxed: string };
export type DriverCapabilities = Record<DriverCapability, CapabilityGrade>;

/** "yes", "relaxed" or "no", for the docs table and tests. */
export const gradeName = (grade: CapabilityGrade): "yes" | "relaxed" | "no" =>
  typeof grade === "object" ? "relaxed" : grade ? "yes" : "no";

const LIMITED: Omit<DriverCapabilities, "presetSessionId" | "runTools"> = {
  outputSchema: false,
  readOnly: false,
  untrusted: false,
  noTools: false,
  userMcp: false,
  budget: false,
};

/**
 * Each harness's headless CLI: `claude -p` can be held to everything; `codex exec` returns structured output and runs
 * isolated read-only, and keeps the untrusted lockdown and a no-tools run only in part, since it can't confine its reads
 * (a no-tools run is an isolated read-only one in an empty folder); Antigravity's `agy` does everything but a budget,
 * over ACP for anything but an edit; the Copilot CLI only does work in a folder. Each claim was
 * checked against the real CLI (docs/features/sail.md#headless-drivers). The server's drivers read them from here.
 */
export const HEADLESS_CAPABILITIES: Record<AgentHarness, DriverCapabilities> = {
  "claude-code": {
    outputSchema: true,
    readOnly: true,
    untrusted: true,
    noTools: true,
    userMcp: true,
    budget: true,
    presetSessionId: true,
    runTools: true,
  },
  // `--output-schema` (strict), `--sandbox read-only` with `--ignore-user-config`, and `-c mcp_servers.<name>…` for the
  // board's endpoint as its only server. `untrusted` and `noTools` only in part: its read-only sandbox still reads any
  // file the user can (checked on codex-cli 0.173.0).
  codex: {
    ...LIMITED,
    outputSchema: true,
    readOnly: true,
    untrusted: {
      relaxed:
        "Codex can't confine its file reads, so text anyone can write (an issue, a pull request's comments, a repository's files) could make it copy a local file into what it returns.",
    },
    // It can't be started with no tools: the headless executor runs such a request read-only and isolated in an empty
    // folder of its own instead (docs/features/sail.md#no-tools-runs).
    noTools: {
      relaxed:
        "Codex can't be started with no tools, so a run that needs none (an import, Ask) runs read-only and apart from your setup in an empty folder, where it could still read your files and put them in its answer.",
    },
    // Keeps the user's config.toml. A read-only run switches every other server off and enables only the named tools
    // (`enabled_tools`, exact names only), each approved (`tools.<tool>.approval_mode`). An edit run keeps every server
    // and approves the named tools: the user chose to run their own servers there (2026-12-05).
    userMcp: {
      relaxed:
        "Codex holds a read-only run, such as a ticket import, to the MCP tools it names, or to the tools a server marks read-only when a rule names a whole server or a pattern (mcp__jira__search_*). An automation's agent edits with every server in your Codex config loaded: the tools it names are approved, and any tool a server marks read-only can run.",
    },
    presetSessionId: false,
    runTools: true,
  },
  // Not yet: whether the Copilot CLI can be held to one given MCP server is tracked on its own.
  "copilot-cli": { ...LIMITED, presetSessionId: true, runTools: false },
  // Every run over ACP (`agy acp`): a config folder of its own with strict permissions, so it asks the board before
  // each file, shell and MCP call, and a hook that applies the run's policy first and turns off the tools that never
  // ask (search_web among them, but for an edit); a read-only run's workspace an empty folder, so a checkout's own
  // hooks don't run; its folder and its answer served as run tools (checked on agy 1.5.21, 1.5.24 and 1.5.27). It picks its
  // own conversation id, and has no tool rules of Claude Code's syntax or budget.
  antigravity: {
    ...LIMITED,
    outputSchema: true,
    readOnly: true,
    untrusted: true,
    noTools: true,
    // The server's entry from the user's mcp_config.json in session/new, and each call answered by the run's policy,
    // which names the rules' tools: an edit's MCP calls (its user servers load lazily, behind call_mcp_tool) included.
    userMcp: true,
    presetSessionId: false,
    runTools: true,
  },
};

/** What an operation can ask of the provider that runs it. */
export const OperationNeed = z.enum([
  "outputSchema",
  "readOnly",
  "untrusted",
  "noTools",
  "userMcp",
  "runTools",
  "edit",
]);
export type OperationNeed = z.infer<typeof OperationNeed>;

/** The capability a need takes; `edit` is work in a folder, which every headless CLI does. */
const NEED_CAPABILITY: Record<OperationNeed, DriverCapability | null> = {
  outputSchema: "outputSchema",
  readOnly: "readOnly",
  untrusted: "untrusted",
  noTools: "noTools",
  userMcp: "userMcp",
  runTools: "runTools",
  edit: null,
};

/** A need in words, after "a provider that can". */
export const NEED_WORDS: Record<OperationNeed, string> = {
  outputSchema: "return structured output",
  readOnly: "run read-only, apart from your own setup",
  untrusted: "lock a run down to read untrusted input",
  noTools: "run with no tools",
  userMcp: "use your own MCP servers",
  runTools: "use the board's run tools",
  edit: "edit code",
};

/**
 * What a headless run asks of its provider, as the server builds it (sail/actions.ts) and an automation's form
 * shows it. The one place a run's shape becomes needs, so the resolver, the picker and a provider check can't drift.
 */
export interface RunShape {
  access: "edit" | "read-only" | "none";
  outputSchema?: object | boolean | null | undefined;
  /** A read-only run held apart from the user's setup (input the user trusts: a task's diff, a PR). Untrusted implies it. */
  isolated?: boolean | undefined;
  untrusted?: boolean | undefined;
  /**
   * Allow rules in Claude Code's syntax: a custom automation's own tools, a ticket import's. One that names an MCP server
   * of the user's makes the run need it (userMcp); a built-in tool's (`WebFetch`) is Claude Code's alone, and an edit
   * run elsewhere has its CLI's own tools anyway.
   */
  tools?: readonly string[] | undefined;
  /** Deny rules in Claude Code's syntax for the user's MCP tools: a ticket import's. */
  deniedTools?: readonly string[] | undefined;
  /** It is served the board's run tools (`/mcp/run`). */
  runTools?: boolean | undefined;
}

/** What a run of this shape needs of its provider. */
export function runNeeds(shape: RunShape): OperationNeed[] {
  const out: OperationNeed[] = [];
  if (shape.access === "edit") out.push("edit");
  if (shape.access === "none") out.push("noTools");
  if (shape.outputSchema) out.push("outputSchema");
  // The untrusted lockdown is an isolated read-only run and more.
  if (shape.access === "read-only" && shape.isolated && !shape.untrusted) out.push("readOnly");
  if (shape.untrusted) out.push("untrusted");
  if (shape.runTools) out.push("runTools");
  if (userMcpServers(shape.tools, BRAND.id).length > 0 || (shape.deniedTools?.length ?? 0) > 0) out.push("userMcp");
  return out;
}

/** What a harness's headless CLI makes of an operation's needs. */
export interface NeedsCheck {
  /** Needs it can't meet: it can't run the operation. */
  missing: OperationNeed[];
  /** Needs it meets only in part (a relaxed grade): it runs the operation like any other, and the run carries the note. */
  relaxed: OperationNeed[];
}

const gradeFor = (harness: AgentHarness, need: OperationNeed): CapabilityGrade => {
  const capability = NEED_CAPABILITY[need];
  return capability === null || HEADLESS_CAPABILITIES[harness][capability];
};

/** The needs a harness's headless CLI can't meet, and the ones it meets only in part, each in the order given. */
export function checkNeeds(harness: AgentHarness, needs: readonly OperationNeed[]): NeedsCheck {
  const out: NeedsCheck = { missing: [], relaxed: [] };
  for (const need of needs) {
    const grade = gradeFor(harness, need);
    if (grade === false) out.missing.push(need);
    else if (grade !== true) out.relaxed.push(need);
  }
  return out;
}

/** The needs a harness's headless CLI can't meet, in the order given. A need it meets in part isn't one. */
export const missingNeeds = (harness: AgentHarness, needs: readonly OperationNeed[]): OperationNeed[] =>
  checkNeeds(harness, needs).missing;

/** The notes of a harness's relaxed capabilities, in the table's order: what its Providers entry tells the user. */
export const relaxedNotes = (harness: AgentHarness): string[] =>
  Object.values(HEADLESS_CAPABILITIES[harness]).flatMap((grade) => (typeof grade === "object" ? [grade.relaxed] : []));

/**
 * The note a harness carries for these needs, or null: what could go wrong when it runs an operation whose lockdown
 * it keeps only in part. The picker shows it on the provider and the run repeats it in its detail.
 */
export function needsNote(harness: AgentHarness, needs: readonly OperationNeed[]): string | null {
  const notes = [
    ...new Set(
      checkNeeds(harness, needs).relaxed.flatMap((need) => {
        const grade = gradeFor(harness, need);
        return typeof grade === "object" ? [grade.relaxed] : [];
      }),
    ),
  ];
  return notes.join(" ") || null;
}

// ── The registry ─────────────────────────────────────────────────────────

export const OperationId = z.enum([
  "reviewer",
  "boardReviewer",
  "prReview",
  "prFix",
  "taskRun",
  "orchestrate",
  "improve",
  "customTask",
  "customDetached",
  "issueImport",
  "ask",
  "projectChecklist",
  "launch",
]);
export type OperationId = z.infer<typeof OperationId>;

/**
 * The operations with a model of their own in Settings, each on the page of what it is for. The rest have none: a new
 * session (`launch`) and a custom automation on a task run on the task's model, `ask`, project checklists and an
 * automation with no task on their default, unless the hand-off or automation itself picks one.
 */
export const BoardOperationId = OperationId.extract([
  "reviewer",
  "boardReviewer",
  "prReview",
  "prFix",
  "taskRun",
  "orchestrate",
  "improve",
  "issueImport",
]);
export type BoardOperationId = z.infer<typeof BoardOperationId>;

export const isBoardOperation = (op: OperationId): op is BoardOperationId => BoardOperationId.safeParse(op).success;

export interface OperationInfo {
  label: string;
  /** What the provider must be able to do. A run may ask for more (a custom automation's tools). */
  needs: readonly OperationNeed[];
  /** It works on one task, so `inherit` at the bottom is the task's own model. */
  taskScoped: boolean;
  /** Its default: a tier, or inherit. Never a provider's model. */
  default: ModelChoice;
  /** Task and project reviewer overrides apply to it. */
  reviewerOverrides?: boolean;
  /** A task's own model for it (`task.operationModels`) applies to it, above the automation's (TaskOperationId). */
  taskOverride?: boolean;
}

/** Every operation that runs a model, in the order a settings page lists them. */
export const OPERATIONS: Record<OperationId, OperationInfo> = {
  taskRun: { label: "Task runs", needs: ["edit"], taskScoped: true, default: INHERIT, taskOverride: true },
  launch: { label: "New sessions", needs: [], taskScoped: true, default: INHERIT },
  reviewer: {
    label: "Reviewer subagent",
    needs: [],
    taskScoped: true,
    default: INHERIT,
    reviewerOverrides: true,
  },
  boardReviewer: {
    label: "Board reviewer",
    // runHeadlessReview: the user's own task, read-only and apart from their setup, with a findings schema.
    needs: ["outputSchema", "readOnly"],
    taskScoped: true,
    default: { tier: "standard" },
    reviewerOverrides: true,
  },
  prReview: {
    label: "PR review",
    // Read-only and apart from the user's setup, not locked down: only PRs of the board's own tasks or of people the
    // user listed are reviewed, and the board hides comments by anyone else (ADR 0055).
    needs: ["outputSchema", "readOnly", "runTools"],
    taskScoped: true,
    default: { tier: "standard" },
  },
  prFix: { label: "PR fix", needs: ["edit"], taskScoped: true, default: INHERIT, taskOverride: true },
  orchestrate: {
    label: "Orchestrate",
    // It reads PR and CI text anyone can write, through its run tools: board tools, start_task_session (ADR 0018), and
    // its pull requests and CI. It answers in a schema (its handover).
    needs: ["outputSchema", "untrusted", "runTools"],
    taskScoped: false,
    default: { tier: "standard" },
  },
  improve: {
    label: SAIL_IMPROVE_TITLE,
    // Like Orchestrate: it reads text agents and people wrote, served only the board tools it uses, and answers in a
    // schema.
    needs: ["outputSchema", "untrusted", "runTools"],
    taskScoped: false,
    default: { tier: "deep" },
  },
  customTask: {
    label: "Custom automations on a task",
    needs: ["edit"],
    taskScoped: true,
    default: INHERIT,
    taskOverride: true,
  },
  customDetached: {
    label: "Custom automations without a task",
    needs: [],
    taskScoped: false,
    default: { tier: "light" },
  },
  issueImport: {
    label: "Issue import",
    // runImport: a GitHub issue (text anyone can write) in the prompt, with a schema. A ticket also needs the user's
    // own MCP servers (IMPORT_TICKET_NEEDS).
    needs: ["outputSchema", "untrusted"],
    taskScoped: false,
    default: { tier: "light" },
  },
  // The user's own question, answered with no tools from the settings list in its prompt.
  ask: { label: "Ask", needs: ["outputSchema", "noTools"], taskScoped: false, default: { tier: "light" } },
  projectChecklist: {
    label: "Project checklists",
    // generateChecklist: reads the project's checkout, whose files anyone with commit access wrote, with a schema.
    needs: ["outputSchema", "untrusted"],
    taskScoped: false,
    default: { tier: "light" },
  },
};

/**
 * The operations Sail runs on one task that the task can pick its own model for (`task.operationModels`): Start
 * planned tasks, Fix PRs and custom automations on it. Its PR reviewers are `prReviewers`, and its reviewers'
 * `reviewModel`.
 */
export const TaskOperationId = z.enum(["taskRun", "prFix", "customTask"]);
export type TaskOperationId = z.infer<typeof TaskOperationId>;

/**
 * How a task's own pick runs one of its operations, overriding where Sail would run it: `headless` in the background.
 * `terminal` is no longer offered (Sail opens no terminal): a pick that old settings or a migrated board hold runs
 * headless (effectiveRunner).
 */
export const TaskRunMode = z.enum(["headless", "terminal"]);
export type TaskRunMode = z.infer<typeof TaskRunMode>;

/**
 * A task's own pick for one operation: a model (a tier, a custom model or a provider's model) and, optionally, how it
 * runs; or a T3 Code model, which runs it as a T3 thread on that model. A model without `runs` keeps the automation's
 * runner, unless it is a provider's, which runs headless (effectiveRunner).
 */
export const TaskOperationChoice = z.union([
  z.object({ t3: T3ModelBinding }),
  z.object({ model: ModelChoiceSchema, runs: TaskRunMode.optional() }),
]);
export type TaskOperationChoice = z.infer<typeof TaskOperationChoice>;

/** A task's own pick per operation; one left out follows the automation, then the board. */
export const TaskOperationModels = z.partialRecord(TaskOperationId, TaskOperationChoice);
export type TaskOperationModels = z.infer<typeof TaskOperationModels>;

/**
 * A change to a task's operation picks: each operation named is set, or cleared by null; the rest stay. Null for the
 * whole field clears them all.
 */
export const TaskOperationModelsInput = z.partialRecord(TaskOperationId, TaskOperationChoice.nullable());
export type TaskOperationModelsInput = z.infer<typeof TaskOperationModelsInput>;

/** Each task operation as the task panel and get_task name it. */
export const TASK_OPERATION_LABELS: Record<TaskOperationId, string> = {
  taskRun: "Start task",
  prFix: "Fix PR",
  customTask: "Custom automations",
};

/** Whether an operation is one a task can pick its own model for. */
export const isTaskOperation = (op: OperationId): op is TaskOperationId => OPERATIONS[op].taskOverride === true;

/**
 * What a model setting says of a run that could go to T3 Code: a provider's model takes it off T3 Code (the server's
 * effectiveRunner), so it is said where the model is picked.
 */
export const PROVIDER_MODEL_HEADLESS =
  "A provider's model always runs headless, on that provider's CLI, even when agents run in T3 Code only.";

/** The model a task's pick runs on, or null for a T3 Code pick (whose model is T3's). */
export const taskChoiceModel = (choice: TaskOperationChoice | null | undefined): ModelChoice | null =>
  choice && "model" in choice ? choice.model : null;

/**
 * Where a task's pick sends the run: T3 Code for a T3 Code model, else the `runs` it names. Null leaves it
 * to the model and the automation's runner (effectiveRunner): a pick with no `runs`.
 */
export const taskChoiceRunner = (choice: TaskOperationChoice | null | undefined): "t3" | TaskRunMode | null =>
  !choice ? null : "t3" in choice ? "t3" : (choice.runs ?? null);

/** The task's pick for a run's operation, when the operation is one a task can pick for. */
export const taskOperationChoice = (
  task: { operationModels?: TaskOperationModels | null | undefined } | null | undefined,
  op: OperationId,
): TaskOperationChoice | null => (task && isTaskOperation(op) ? (task.operationModels?.[op] ?? null) : null);

/** A task's pick with nothing in it dropped: an inherit model that names no way to run is no pick at all. */
function cleanTaskChoice(choice: TaskOperationChoice): TaskOperationChoice | null {
  if ("t3" in choice) return choice;
  if (choice.model === INHERIT && !choice.runs) return null;
  return choice.runs ? { model: choice.model, runs: choice.runs } : { model: choice.model };
}

/** A task's stored operation picks, each read on its own; empty picks and anything that doesn't parse are dropped. */
export function readTaskOperationModels(stored: unknown): TaskOperationModels {
  if (!stored || typeof stored !== "object") return {};
  const out: TaskOperationModels = {};
  for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
    const id = TaskOperationId.safeParse(key);
    const choice = TaskOperationChoice.safeParse(value);
    const clean = choice.success ? cleanTaskChoice(choice.data) : null;
    if (id.success && clean) out[id.data] = clean;
  }
  return out;
}

/** The task's operation models after a change; an empty result is stored as none. */
export function applyTaskOperationModels(
  current: TaskOperationModels,
  change: TaskOperationModelsInput | null,
): TaskOperationModels {
  if (change === null) return {};
  return readTaskOperationModels({ ...current, ...change });
}

/** Whether two picks for one operation are the same: the same T3 model and options, or the same model run the same way. */
export function sameTaskOperationChoice(a: TaskOperationChoice | null, b: TaskOperationChoice | null): boolean {
  if (!a || !b) return a === b;
  if ("t3" in a || "t3" in b) {
    if (!("t3" in a) || !("t3" in b)) return false;
    const [x, y] = [a.t3.selection, b.t3.selection];
    const options = (s: typeof x) => JSON.stringify([...s.options].sort((p, q) => p.id.localeCompare(q.id)));
    return x.instanceId === y.instanceId && x.model === y.model && options(x) === options(y);
  }
  return sameModelChoice(a.model, b.model) && (a.runs ?? null) === (b.runs ?? null);
}

/** Whether two tasks' operation picks are the same for every operation. */
export const sameTaskOperationModels = (a: TaskOperationModels, b: TaskOperationModels): boolean =>
  TaskOperationId.options.every((op) => sameTaskOperationChoice(a[op] ?? null, b[op] ?? null));

/** What a ticket import asks beyond the issue import's needs: the user's own MCP servers, held to its tools. */
export const IMPORT_TICKET_NEEDS: readonly OperationNeed[] = ["userMcp"];

/** The model picked in Settings per operation; one left out takes its default. */
export const OperationModels = z.partialRecord(BoardOperationId, ModelChoiceSchema);
export type OperationModels = z.infer<typeof OperationModels>;

/**
 * Stored operation models, each read on its own: one that doesn't parse (a hand edit), or of an operation that has no
 * setting any more, is passed over.
 */
export function readOperationModels(stored: unknown): OperationModels {
  if (!stored || typeof stored !== "object") return {};
  const out: OperationModels = {};
  for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
    const id = BoardOperationId.safeParse(key);
    const choice = ModelChoiceSchema.safeParse(value);
    if (id.success && choice.success) out[id.data] = choice.data;
  }
  return out;
}

// ── The resolver ─────────────────────────────────────────────────────────

export interface OperationSettings extends ModelSettings {
  operationModels: OperationModels;
  providers: readonly ProviderSetting[];
}

/** The user's own MCP servers a run's tools name, and what each provider's CLI lists where the run goes. */
export interface UserMcp {
  servers: readonly string[];
  /** By provider; null or absent for one that hasn't said. */
  lists: Partial<Record<AgentHarness, readonly string[] | null>>;
  /** The providers known to work where the run goes: tried before the others, which may be signed out. */
  ready?: readonly AgentHarness[] | undefined;
}

/** What the operation is run for, each level optional. */
export interface OperationContext {
  task?: { labels: readonly string[]; suggestedModel: SuggestedModel | null } | null;
  /**
   * The task's own choice for the operation: its reviewer model for the reviewers, its `operationModels` entry for a
   * TaskOperationId. With `projectOverride`, the project's reviewer model; each read only for operations it applies to.
   */
  taskOverride?: ModelChoice | null;
  projectOverride?: ModelChoice | null;
  /** The automation's config at its scope, then its action's own choice; the first that isn't inherit wins. */
  automation?: ReadonlyArray<ModelChoice | null | undefined>;
  /** What this run asks beyond the operation's needs (a custom automation's tools). */
  needs?: readonly OperationNeed[];
  /**
   * The provider picked for this run's own MCP servers (a ticket system's, an automation's), and why it is that one, in
   * words a refusal or note can carry ("set on the ticket system Jira"). Only read when the run needs `userMcp`; absent
   * takes the one that has the servers.
   */
  mcpProvider?: McpProviderChoice | null | undefined;
  /** What `userMcp` needs, where it is known. Absent, the first provider that could have the servers is taken. */
  userMcp?: UserMcp | undefined;
}

/** The provider that runs a request using the user's own MCP servers, and why that one. */
export interface McpProviderChoice {
  provider: AgentHarness;
  where: string;
}

/** What a provider's list has of the servers: all of them, not all, or `unknown` when it hasn't said. */
export const mcpServersIn = (
  list: readonly string[] | null | undefined,
  servers: readonly string[],
): "all" | "lacks" | "unknown" =>
  servers.length === 0 ? "all" : !list ? "unknown" : servers.every((s) => list.includes(s)) ? "all" : "lacks";

/**
 * What a provider has of the servers over several machines: a run goes to one of them, so one machine must have them
 * all. That machine's list, else null while one hasn't said, else the list of the one that lacks the fewest.
 */
export function mcpListOver(
  lists: ReadonlyArray<readonly string[] | null>,
  servers: readonly string[],
): readonly string[] | null {
  const all = lists.find((list) => mcpServersIn(list, servers) === "all");
  if (all) return all;
  const said = lists.filter((list) => list !== null);
  if (said.length === 0 || said.length < lists.length) return null;
  const lacks = (list: readonly string[]) => servers.filter((server) => !list.includes(server)).length;
  return said.toSorted((a, b) => lacks(a) - lacks(b))[0]!;
}

/** The order providers are looked in for the user's own MCP servers: those known to work there, then the rest. */
export const mcpTryOrder = (
  providers: readonly AgentHarness[],
  ready: readonly AgentHarness[] | undefined,
): AgentHarness[] =>
  ready
    ? [...providers.filter((p) => ready.includes(p)), ...providers.filter((p) => !ready.includes(p))]
    : [...providers];

/**
 * The provider for a request that uses the user's own MCP servers (ADR 0022): the one picked for it, else the first of
 * `providers` that has them all, else the first that hasn't said what it has (a list that can't be read refuses
 * nothing; the machine looks again before it starts). Null when every one of them lacks a server.
 */
export function mcpProviderOf(
  ctx: Pick<OperationContext, "mcpProvider" | "userMcp">,
  providers: readonly AgentHarness[],
): McpProviderChoice | null {
  if (ctx.mcpProvider) return ctx.mcpProvider;
  const { servers = [], lists = {}, ready } = ctx.userMcp ?? {};
  const known = ctx.userMcp !== undefined && servers.length > 0;
  const order = mcpTryOrder(providers, ready);
  const has = known ? order.find((p) => mcpServersIn(lists[p], servers) === "all") : order[0];
  if (has) return { provider: has, where: known ? `it has ${listWords(servers)}` : "the first one switched on" };
  const unsure = order.find((p) => mcpServersIn(lists[p], servers) === "unknown");
  return unsure ? { provider: unsure, where: `it hasn't said whether it has ${listWords(servers)}` } : null;
}

/**
 * The choice that applies to an operation, before a provider is picked, most specific first: the task's own choice
 * (its reviewer model, or its model for a TaskOperationId), the project's reviewer model, the automation's config, the board's setting, the operation's default. `inherit` defers
 * to the next. When all of them inherit, a task-scoped operation takes the task's own model (resolveTaskModel), and
 * anything else the light tier. A custom model since deleted is passed over with a note.
 */
export function resolveOperationChoice(
  op: OperationId,
  ctx: OperationContext,
  settings: ModelSettings & { operationModels: OperationModels },
): RunModel {
  const info = OPERATIONS[op];
  type Level = [RunModelSource, ModelChoice | null | undefined];
  const levels: Level[] = [
    ...(info.reviewerOverrides ? [["task", ctx.taskOverride] as Level, ["project", ctx.projectOverride] as Level] : []),
    ...(info.taskOverride ? [["task", ctx.taskOverride] as Level] : []),
    ...(ctx.automation ?? []).map((choice): Level => ["automation", choice]),
    ["board", isBoardOperation(op) ? settings.operationModels[op] : null],
    ["default", info.default],
  ];
  const notes: string[] = [];
  const note = () => notes.join("\n") || null;
  for (const [source, choice] of levels) {
    // The board's inherit, set on purpose, on an operation on a task skips its default for the task's own model, so a
    // tier default (PR review, the board reviewer) can still follow the task.
    if (choice === INHERIT && source === "board" && info.taskScoped) break;
    if (!choice || choice === INHERIT) continue;
    if ("tier" in choice) {
      return {
        profile: tierProfile(settings.modelTiers, choice.tier),
        explicit: null,
        source,
        label: null,
        note: note(),
      };
    }
    if ("profile" in choice) {
      const profile = settings.modelProfiles.find((p) => p.id === choice.profile);
      if (profile) return { profile: customProfile(profile), explicit: null, source, label: null, note: note() };
      notes.push(
        `The model "${choice.profile}" set for ${info.label} no longer exists in Settings → Models, so the next setting was used.`,
      );
      continue;
    }
    return { profile: null, explicit: choice, source, label: null, note: note() };
  }
  return resolveTaskModel(info.taskScoped ? (ctx.task ?? null) : null, settings, note());
}

/** What runs an operation: a provider, its model (null for the CLI's default) and effort, and why. */
export interface ResolvedModel {
  ok: true;
  provider: AgentHarness;
  model: string | null;
  effort: CliEffort | null;
  source: RunModelSource;
  /** The choice it came from. */
  choice: RunModel;
  /**
   * Fallbacks worth telling the user about (another provider, no model for it, a deleted model) and the lockdown note,
   * else null.
   */
  note: string | null;
  /** What could go wrong on this provider, from its relaxed capabilities (needsNote), else null. Also in `note`. */
  warning: string | null;
}

export interface ModelRefusal {
  ok: false;
  /** Why nothing can run it, in words a person can act on. */
  reason: string;
  /** Set when no provider on can do it: what one has to do for it (" that can …"), empty when any would. */
  providerFor?: string;
}

export type OperationResolution = ResolvedModel | ModelRefusal;

/** The record a run keeps of what it ran on (`SailRun.model`). */
export const RunModelRecord = z.object({
  provider: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  source: z.string(),
});
export type RunModelRecord = z.infer<typeof RunModelRecord>;

export const runModelRecord = (
  resolved: Pick<ResolvedModel, "provider" | "model" | "effort" | "source">,
): RunModelRecord => ({
  provider: resolved.provider,
  model: resolved.model,
  effort: resolved.effort,
  source: resolved.source,
});

/**
 * The provider T3 Code files a model under, from the instance id the tier saved ("claudeAgent", "codex", "antigravity"), or null
 * when it is none of the CLIs'. Lets a tier's T3 model stand in for a CLI model it doesn't set.
 */
export function t3InstanceHarness(instanceId: string): AgentHarness | null {
  const id = instanceId.toLowerCase();
  if (id.startsWith("claude")) return "claude-code";
  if (id.startsWith("codex")) return "codex";
  if (id.startsWith("copilot") || id.startsWith("github")) return "copilot-cli";
  if (id.startsWith("antigravity")) return "antigravity";
  return null;
}

/** A profile's model on a harness: its CLI model, else its T3 model when T3 files it under that harness. */
function profileModelOn(
  profile: RunProfile,
  harness: AgentHarness,
): { model: string; effort: CliEffort | null } | null {
  const cli = profileCliModel(profile, harness);
  if (cli) return { model: cli, effort: profileCliEffort(profile, harness) };
  const t3 = profile.setting.t3?.selection;
  // The effort goes with the CLI model it was set for, so a T3 model standing in carries none.
  return t3 && t3InstanceHarness(t3.instanceId) === harness ? { model: t3.model, effort: null } : null;
}

const harnessLabel = (harness: AgentHarness) => AGENT_HARNESSES[harness].label;

/**
 * The harnesses with a headless driver that the board offers. A harness added without a driver must be filtered out
 * here, so no operation resolves to it and the pickers grey it out.
 */
export const HEADLESS_HARNESSES: readonly AgentHarness[] = OFFERED_HARNESSES;

/** The headless providers switched on, in the Providers page's order (providersOn). */
const activeHarnesses = (settings: { providers: readonly ProviderSetting[] }): AgentHarness[] =>
  providersOn(settings).flatMap((id) => {
    const harness = AgentHarness.safeParse(id);
    return harness.success && HEADLESS_HARNESSES.includes(harness.data) ? [harness.data] : [];
  });

/**
 * The providers that may run a request using the user's own MCP servers, in the order they are tried: those switched on
 * that can do what it needs, in the Providers page's order.
 */
export const userMcpProviders = (
  settings: { providers: readonly ProviderSetting[] },
  needs: readonly OperationNeed[],
): AgentHarness[] => activeHarnesses(settings).filter((h) => missingNeeds(h, needs).length === 0);

const listWords = (words: readonly string[]): string =>
  words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

/**
 * The model and provider an operation runs on, or why it can't run. The choice is resolveOperationChoice's. A typed
 * model runs on its own provider, which must be added, switched on and able to do what the operation needs. A tier or
 * custom model runs on its preferred provider when that is all three, else on the first provider in the
 * Providers page's order that is all three and has a model for it (a T3 model T3 files under it counts), else on the first
 * that is all three, on the CLI's default model. Any fallback is in `note`. With no such provider at all it refuses,
 * and never runs something else quietly. A provider that meets a need only in part (a relaxed grade) counts like any
 * other (ADR 0022): its note is in `note` and `warning`.
 */
export function resolveOperationModel(
  op: OperationId,
  ctx: OperationContext,
  settings: OperationSettings,
): OperationResolution {
  const info = OPERATIONS[op];
  const choice = resolveOperationChoice(op, ctx, settings);
  const needs = [...new Set([...info.needs, ...(ctx.needs ?? [])])];
  const active = activeHarnesses(settings);
  const able = active.filter((h) => missingNeeds(h, needs).length === 0);
  const usesMcp = needs.includes("userMcp");
  // A typed model's provider is the only one it can run on, so the servers are looked for there.
  const typed = choice.explicit?.provider;
  const mcp = usesMcp ? mcpProviderOf(ctx, typed ? able.filter((h) => h === typed) : able) : null;
  if (mcp) {
    const runsThem = `your own MCP servers, which run on ${harnessLabel(mcp.provider)} (${mcp.where})`;
    if (active.length > 0 && !active.includes(mcp.provider)) {
      return {
        ok: false,
        reason: `${info.label} uses ${runsThem}, and ${harnessLabel(mcp.provider)} isn't added and switched on in Settings → Providers.`,
      };
    }
    const missing = missingNeeds(mcp.provider, needs);
    if (missing.length > 0) {
      return {
        ok: false,
        reason: `${info.label} uses ${runsThem}, and ${harnessLabel(mcp.provider)} can't ${listWords(missing.map((n) => NEED_WORDS[n]))}.`,
      };
    }
    if (typed && typed !== mcp.provider) {
      return {
        ok: false,
        reason: `${info.label} is set to run ${choice.explicit!.model} on ${harnessLabel(typed)}, but it uses ${runsThem}.`,
      };
    }
  } else if (usesMcp && able.length > 0 && (!typed || able.includes(typed))) {
    const servers = ctx.userMcp?.servers ?? [];
    const one = servers.length === 1;
    const named = `the MCP server${one ? "" : "s"} ${listWords(servers.map((s) => `"${s}"`))}`;
    const looked = typed ? [typed] : able;
    const nowhere =
      looked.length === 1
        ? `${harnessLabel(looked[0]!)} doesn't have ${one ? "it" : "them all"}`
        : `no provider has ${one ? "it" : "them all"} (looked in ${listWords(looked.map(harnessLabel))})`;
    return {
      ok: false,
      reason: `${info.label} uses ${named}, and ${nowhere}. Set ${one ? "it" : "them"} up there first.`,
    };
  }
  const capable = mcp ? active.filter((h) => h === mcp.provider) : able;
  const notes = [choice.note];
  const done = (provider: AgentHarness, model: string | null, effort: CliEffort | null): ResolvedModel => {
    const warning = needsNote(provider, needs);
    return {
      ok: true,
      provider,
      model,
      // What the run records and shows is what the CLI is given.
      effort: modelNamesItsEffort(provider, model) ? null : effort,
      source: choice.source,
      choice,
      note: [...notes, warning].filter(Boolean).join("\n") || null,
      warning,
    };
  };

  if (choice.explicit) {
    const { provider, model, effort } = choice.explicit;
    if (!HEADLESS_HARNESSES.includes(provider)) {
      return {
        ok: false,
        reason: `${info.label} is set to run ${model} on ${harnessLabel(provider)}, which can't run it yet.`,
      };
    }
    if (!active.includes(provider)) {
      return {
        ok: false,
        reason: `${info.label} is set to run ${model} on ${harnessLabel(provider)}, which isn't added and switched on in Settings → Providers.`,
      };
    }
    const missing = missingNeeds(provider, needs);
    if (missing.length > 0) {
      return {
        ok: false,
        reason: `${info.label} is set to run on ${harnessLabel(provider)}, which can't ${listWords(missing.map((n) => NEED_WORDS[n]))}.`,
      };
    }
    return done(provider, model, cliEffortFor(provider, effort));
  }

  // resolveOperationChoice always ends on a profile when nothing is typed.
  const profile = choice.profile!;
  const named = describeChoice(choice) ?? profile.name;
  const preferred = profile.setting.provider;
  const preferredRuns = preferred !== undefined && capable.includes(preferred);

  if (capable.length === 0) {
    const wanted = needs.filter((n) => NEED_CAPABILITY[n] !== null);
    const can = wanted.length > 0 ? ` that can ${listWords(wanted.map((n) => NEED_WORDS[n]))}` : "";
    return {
      ok: false,
      reason: `${info.label} needs a provider${can}; add one in Settings → Providers.`,
      providerFor: can,
    };
  }

  let provider: AgentHarness;
  if (preferredRuns) provider = preferred;
  else {
    provider = capable.find((h) => profileModelOn(profile, h)) ?? capable[0]!;
    if (preferred && mcp && active.includes(preferred)) {
      notes.push(
        `${named} prefers ${harnessLabel(preferred)}, but your own MCP servers run on ${harnessLabel(provider)} (${mcp.where}), so ${harnessLabel(provider)} ran it.`,
      );
    } else if (preferred) {
      const why = !active.includes(preferred)
        ? "isn't added and switched on in Settings → Providers"
        : `can't ${listWords(missingNeeds(preferred, needs).map((n) => NEED_WORDS[n]))}`;
      notes.push(`${named} prefers ${harnessLabel(preferred)}, which ${why}, so ${harnessLabel(provider)} ran it.`);
    }
  }
  const on = profileModelOn(profile, provider);
  if (!on && (profile.setting.t3 || Object.values(profile.setting.cli ?? {}).some(Boolean))) {
    notes.push(`${named} has no ${harnessLabel(provider)} model in Settings → Models, so the CLI's default ran.`);
  }
  return done(provider, on?.model ?? null, on?.effort ?? null);
}

/** "Model: Deep tier (Opus), from label x: opus on Claude Code": the line a run notes about its model. */
export function describeResolution(resolved: ResolvedModel): string {
  const named = describeRunModel(resolved.choice);
  const model = resolved.model ?? "the CLI's default model";
  const head = named && !resolved.choice.explicit ? `${named}: ${model}` : model;
  return `Model: ${head} on ${harnessLabel(resolved.provider)}${resolved.effort ? `, ${resolved.effort} effort` : ""}`;
}

// ── The reviewer subagent's line ─────────────────────────────────────────

const CLAUDE_AGENT_ALIASES = ["opus", "sonnet", "haiku", "fable"] as const;

/**
 * The short name Claude Code's Agent tool takes for a model (`opus`, `sonnet`, `haiku`, `fable`), read from the
 * model id the user saved ("claude-opus-5-5", "opus[1m]"); null when the id names none of them.
 */
export const claudeAgentAlias = (modelId: string): string | null =>
  CLAUDE_AGENT_ALIASES.find((alias) => modelId.toLowerCase().includes(alias)) ?? null;

/**
 * The line of the review brief that says which model the reviewer subagent runs on, or null when nothing is set above
 * the task's own model (the reviewer then runs on the implementer's own). It names the Claude Code way to pick it and
 * leaves other harnesses to do their best.
 */
export function reviewerModelLine(
  ctx: Pick<OperationContext, "task" | "taskOverride" | "projectOverride">,
  settings: ModelSettings & { operationModels: OperationModels },
): string | null {
  const choice = resolveOperationChoice("reviewer", ctx, settings);
  if (choice.source === "label" || choice.source === "tier" || choice.source === "fallback") return null;
  let claudeModel: string | null = null;
  let subject: string;
  if (choice.explicit) {
    subject = `\`${choice.explicit.model}\`${choice.explicit.provider === "claude-code" ? "" : ` (${harnessLabel(choice.explicit.provider)})`}`;
    if (choice.explicit.provider === "claude-code") claudeModel = choice.explicit.model;
  } else {
    const profile = choice.profile!;
    claudeModel = profileModelOn(profile, "claude-code")?.model ?? null;
    if (profile.tier) {
      const description = modelTierDescription(settings.modelTiers, profile.tier);
      subject = `the ${modelTierLabel(profile.tier).toLowerCase()} tier${description ? ` (${description})` : ""}`;
    } else subject = describeChoice(choice) ?? profile.name;
  }
  const inClaudeCode = claudeModel
    ? `in Claude Code pass \`model: "${claudeAgentAlias(claudeModel) ?? claudeModel}"\` to the Agent tool; elsewhere `
    : "";
  return `Run the reviewer on ${subject}: ${inClaudeCode}pick that model if your harness lets you, else use your own.`;
}

/** The provider ids the MCP hint lists. */
export const activeProviderIds = (settings: { providers: readonly ProviderSetting[] }): ProviderId[] =>
  activeHarnesses(settings);
