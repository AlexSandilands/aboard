import {
  AGENT_DEFAULT_KEYS,
  AGENT_HARNESSES,
  SailAgentDefaults,
  DEFAULT_AGENT_DEFAULTS,
  INHERIT,
  ModelChoice,
  RUNNER_CHOICES,
  isTaskOperation,
  offeredRunner,
  PROVIDER_MODEL_HEADLESS,
  resolveOperationChoice,
  T3_RUNTIME_MODES,
  taskChoiceModel,
  taskChoiceRunner,
  taskOperationChoice,
  type SailField,
  type OperationId,
  type OperationNeed,
  type OperationSettings,
  type RunnerChoice,
  type TaskSummary,
} from "@repo/contracts";
import { z } from "zod";
import type { Automation, AutomationConfig, RunnerRequest, RunnerResult, RunPatch } from "./types.ts";

// The config fields every agent automation shares: which runner, and its limits. An automation spreads
// RUNNER_OPTION_SHAPE into its schema, RUNNER_FIELDS into its fields and RUNNER_DEFAULTS into its defaults; the
// runner reads them back from the config with readRunnerOptions. Runner, timeout and T3 access have board
// defaults (the engine's agentDefaults), which the service lays over the automation's own defaults
// (agentDefaultsFor): a scope only sets them to override the board.

export const RUNNER_OPTION_SHAPE = {
  ...SailAgentDefaults.shape,
  /**
   * The model the run starts on (resolveOperationChoice): inherit takes the board's setting for the operation, then
   * the task's own; or a tier, a custom model, or a model typed for one provider. Before 041_operation_models a typed
   * `model` sat beside it; that migration folded it in.
   */
  modelChoice: ModelChoice,
};

export const RunnerOptions = z.object(RUNNER_OPTION_SHAPE);
export type RunnerOptions = z.infer<typeof RunnerOptions>;

/** The built-in values, under the board's agent defaults. */
export const RUNNER_DEFAULTS: RunnerOptions = { ...DEFAULT_AGENT_DEFAULTS, modelChoice: INHERIT };

export const RUNNER_FIELDS: SailField[] = [
  {
    key: "runner",
    label: "Runner",
    kind: "select",
    help: "Where its runs start.",
    options: RUNNER_CHOICES.map(({ value, label }) => ({ value, label })),
  },
  {
    key: "modelChoice",
    label: "Model",
    kind: "model",
    help: "What its agents run on.",
    info: "Default uses the task's own: a custom model one of its labels picks, else its suggested tier. Models are set in Settings → Models.",
  },
  {
    key: "timeoutMinutes",
    label: "Headless timeout",
    kind: "number",
    min: 1,
    max: 1440,
    unit: "minutes",
    help: "Stops a run after this long.",
  },
  {
    key: "t3Access",
    label: "T3 Code access",
    kind: "select",
    help: "Never more than T3 Code's own default.",
    options: [
      { value: "default", label: "T3 Code's default" },
      ...T3_RUNTIME_MODES.map((m) => ({ value: m.value, label: m.label })),
    ],
  },
];

/**
 * The runner fields for an automation whose runs are `operation` (asking `needs` beyond it), so its Model field greys
 * out the providers that can't run them, and says what a provider's model does to a run that could go to T3 Code.
 */
export const runnerFields = (operation: OperationId, needs: readonly OperationNeed[] = []): SailField[] =>
  RUNNER_FIELDS.map((field) =>
    field.kind === "model"
      ? {
          ...field,
          operation,
          ...(needs.length > 0 ? { needs: [...needs] } : {}),
          ...(isTaskOperation(operation) ? { info: `${field.info} ${PROVIDER_MODEL_HEADLESS}` } : {}),
        }
      : field,
  );

/**
 * The board's agent defaults an automation takes: each one it has a default of its own for, and accepts (Review PRs
 * runs headless only, so a board default of T3 Code leaves its runner alone). Laid over its own defaults, under every
 * scope's config.
 */
export function agentDefaultsFor(
  automation: Pick<Automation, "schema" | "defaults">,
  board: SailAgentDefaults,
): AutomationConfig {
  const shape = automation.schema instanceof z.ZodObject ? (automation.schema.shape as Record<string, z.ZodType>) : {};
  const out: AutomationConfig = {};
  for (const key of AGENT_DEFAULT_KEYS) {
    if (!(key in automation.defaults)) continue;
    const accepts = shape[key];
    if (!accepts || accepts.safeParse(board[key]).success) out[key] = board[key];
  }
  return out;
}

/**
 * The runner options in an automation's config; anything missing or invalid takes the board's agent default, then the
 * built-in one.
 */
export function readRunnerOptions(
  config: Record<string, unknown>,
  board: SailAgentDefaults = DEFAULT_AGENT_DEFAULTS,
): RunnerOptions {
  const out: RunnerOptions = { ...RUNNER_DEFAULTS, ...board };
  for (const key of Object.keys(RUNNER_OPTION_SHAPE) as (keyof RunnerOptions)[]) {
    const parsed = RUNNER_OPTION_SHAPE[key].safeParse(config[key]);
    if (parsed.success) Object.assign(out, { [key]: parsed.data });
  }
  // Old settings and migrated boards may hold "terminal", which is no longer offered: Sail opens no terminal.
  if (out.runner) out.runner = offeredRunner(out.runner);
  return out;
}

/** What decides whether a run can only be headless (`needsHeadless`). */
export type HeadlessNeeds = Pick<RunnerRequest, "access" | "tools" | "outputSchema" | "runTools">;

/**
 * Whether a run can only be headless, whatever its automation's runner: a T3 thread can't be held to read-only, given
 * tools (its own or the board's run tools) or asked for structured output.
 */
export const needsHeadless = (request: HeadlessNeeds): boolean =>
  (request.access ?? "edit") !== "edit" ||
  (request.tools?.length ?? 0) > 0 ||
  Boolean(request.outputSchema) ||
  Boolean(request.runTools);

/** The fields of a run's task its model is resolved against. */
export type RunTask = Pick<TaskSummary, "labels" | "suggestedModel" | "operationModels">;

/** The fields of a run's request its model is resolved against. */
type RunModelRequest = Pick<RunnerRequest, "operation" | "modelChoice" | "mcpProvider"> & HeadlessNeeds;

/**
 * What a run resolves its model against: the task's own choice for the operation (`operationModels`), the automation's
 * choices, config first, and the task's own model.
 */
export const runContext = (
  request: RunModelRequest,
  options: Pick<RunnerOptions, "modelChoice">,
  task: RunTask | null,
) => ({
  task: task ? { labels: task.labels, suggestedModel: task.suggestedModel } : null,
  // A run that must be headless keeps the automation's model too: the task's pick was made for its ordinary runs, and
  // its provider may not be able to do what this one needs.
  taskOverride: needsHeadless(request) ? null : taskChoiceModel(taskOperationChoice(task, request.operation)),
  automation: [options.modelChoice, request.modelChoice],
  ...(request.mcpProvider ? { mcpProvider: { provider: request.mcpProvider, where: "set on this automation" } } : {}),
});

/**
 * Where a run on `task` goes: the place the task's own pick for the operation names (a T3 Code model goes to T3 Code,
 * a CLI pick to its Runs), else headless when its model, wherever it was picked, is a CLI's, which T3 Code can't be
 * asked for, else the automation's runner. A stored "terminal" (old settings, migrated boards) runs headless: Sail
 * opens no terminal. `note` says why, for the run's detail, when the model took it from a runner that uses T3 Code
 * (for Auto, only while T3 Code is a provider the user switched on).
 */
export function effectiveRunner(
  request: RunModelRequest,
  options: Pick<RunnerOptions, "runner" | "modelChoice">,
  task: RunTask | null,
  settings: OperationSettings,
): { runner: Exclude<RunnerChoice, "terminal">; note: string | null } {
  const picked = taskChoiceRunner(taskOperationChoice(task, request.operation));
  const runner = offeredRunner(picked ?? options.runner);
  // What can only be headless is sorted by who asks (needsHeadless), and keeps the runner as set.
  if (picked || runner === "headless" || needsHeadless(request)) return { runner, note: null };
  const { explicit } = resolveOperationChoice(request.operation, runContext(request, options, task), settings);
  if (!explicit) return { runner, note: null };
  const usesT3 = runner === "t3" || settings.providers.some((p) => p.id === "t3-code" && p.enabled);
  const cli = AGENT_HARNESSES[explicit.provider].label;
  return {
    runner: "headless",
    note: usesT3 ? `Ran headless, not in T3 Code: its model, ${explicit.model}, is set to run on ${cli}.` : null,
  };
}

/** Adds a note above whatever detail a run records, as the run's first line, unless it has it already. */
export const withNote = <P extends { detail?: string | null | undefined }>(note: string, patch: P): P =>
  patch.detail !== undefined && !patch.detail?.split("\n").includes(note)
    ? { ...patch, detail: [note, patch.detail].filter(Boolean).join("\n") }
    : patch;

/**
 * Starts a run with `note` (effectiveRunner's, null for none) as the first line of its detail. A nudge gets it only
 * once it says it runs headless: one that reaches the task's T3 thread runs there.
 */
export async function notingHeadless(
  note: string | null,
  request: Pick<RunnerRequest, "kind">,
  update: (patch: RunPatch) => void,
  start: (update: (patch: RunPatch) => void) => Promise<RunnerResult>,
): Promise<RunnerResult> {
  if (!note) return start(update);
  let headless = request.kind !== "nudge";
  if (headless) update({ detail: note });
  const result = await start((patch) => {
    if (patch.runner) headless = patch.runner === "headless";
    update(headless ? withNote(note, patch) : patch);
  });
  return result.runner === "headless" ? withNote(note, result) : result;
}
