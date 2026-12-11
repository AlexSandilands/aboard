import {
  INHERIT,
  RUNNER_CHOICES,
  type ModelChoice,
  type RunnerChoice,
  type T3ModelCatalog,
  type T3ModelSelection,
  type TaskOperationChoice,
  type TaskRunMode,
} from "@repo/contracts";
import { selectionLabel } from "~/components/handoff/handoff.logic";
import type { EffortGroup } from "~/components/models/modelPicker.logic";

// A task's own pick for one of Autopilot's operations on it (Start task, Fix PR, custom automations), as its picker
// reads and writes it: a model, with where a provider's model runs, or a T3 Code model.

/** The effort column's group for where a provider's model runs. */
export const RUNS_GROUP = "runs";

const RUN_MODE_LABELS: Record<TaskRunMode, string> = { headless: "Headless", terminal: "In a terminal" };

/** The model the main list shows as picked: a model pick's, else inherit (a T3 Code pick shows in its own frame). */
export const pickerValue = (choice: TaskOperationChoice | null | undefined): ModelChoice =>
  choice && "model" in choice ? choice.model : INHERIT;

/** A provider's model: it runs on that CLI, so where it runs is the task's to say. */
const isProviderModel = (
  choice: TaskOperationChoice | null | undefined,
): choice is { model: { provider: string } } & TaskOperationChoice =>
  !!choice && "model" in choice && choice.model !== INHERIT && "provider" in choice.model;

/**
 * The task's pick after a model was chosen in the main list. A provider's model runs on its CLI, headless unless the
 * pick already ran in a terminal; a tier or custom model keeps the automation's runner; inherit clears the pick.
 */
export function choiceForModel(
  next: ModelChoice | null,
  current: TaskOperationChoice | null | undefined,
): TaskOperationChoice | null {
  if (!next || next === INHERIT) return null;
  if (!("provider" in next)) return { model: next };
  const runs: TaskRunMode = current && "model" in current && current.runs ? current.runs : "headless";
  return { model: next, runs };
}

/** The pick with its Runs changed; only a provider's model has one. */
export function choiceForRuns(
  current: TaskOperationChoice | null | undefined,
  runs: string | null,
): TaskOperationChoice | null {
  if (!isProviderModel(current) || (runs !== "headless" && runs !== "terminal")) return current ?? null;
  return { ...current, runs };
}

/** The Runs group under a provider's model's effort. */
export function runsGroups(choice: TaskOperationChoice | null | undefined): EffortGroup[] {
  if (!isProviderModel(choice)) return [];
  return [
    {
      id: RUNS_GROUP,
      label: "Runs",
      options: (["headless", "terminal"] as const).map((id) => ({ id, label: RUN_MODE_LABELS[id] })),
      value: ("runs" in choice ? choice.runs : null) ?? "headless",
    },
  ];
}

/** What follows the effort in the trigger: where a provider's model runs. */
export function runsSuffix(choice: TaskOperationChoice | null | undefined): string | null {
  if (!isProviderModel(choice)) return null;
  return ("runs" in choice ? choice.runs : null) === "terminal" ? "Terminal" : "Headless";
}

/** The pick a T3 Code model makes, with its label captured so it reads without asking T3. */
export const t3Choice = (catalog: T3ModelCatalog, selection: T3ModelSelection): TaskOperationChoice => ({
  t3: { selection, label: selectionLabel(catalog, selection) },
});

/**
 * What inherit comes down to for the task: the model, and where the automation runs it at the task's scope ("Opus 5.5 ·
 * T3 Code"). `runner` is null when no one automation applies (custom automations each have their own).
 */
export function inheritText(model: string, runner: RunnerChoice | null): string {
  const where = runner ? RUNNER_CHOICES.find((c) => c.value === runner)?.short : null;
  return where ? `${model} · ${where}` : model;
}
