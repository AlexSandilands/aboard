import {
  INHERIT,
  RUNNER_CHOICES,
  type ModelChoice,
  type RunnerChoice,
  type T3ModelCatalog,
  type T3ModelSelection,
  type TaskOperationChoice,
} from "@repo/contracts";
import { selectionLabel } from "~/components/handoff/handoff.logic";

// A task's own pick for one of Sail's operations on it (Start task, Fix PR, custom automations), as its picker
// reads and writes it: a model, which a provider's model runs headless, or a T3 Code model.

/** The model the main list shows as picked: a model pick's, else inherit (a T3 Code pick shows in its own frame). */
export const pickerValue = (choice: TaskOperationChoice | null | undefined): ModelChoice =>
  choice && "model" in choice ? choice.model : INHERIT;

/** A provider's model: it runs on that CLI, so where it runs is the task's to say. */
const isProviderModel = (
  choice: TaskOperationChoice | null | undefined,
): choice is { model: { provider: string } } & TaskOperationChoice =>
  !!choice && "model" in choice && choice.model !== INHERIT && "provider" in choice.model;

/**
 * The task's pick after a model was chosen in the main list. A provider's model runs headless on its CLI; a tier or
 * custom model keeps the automation's runner; inherit clears the pick.
 */
export function choiceForModel(next: ModelChoice | null): TaskOperationChoice | null {
  if (!next || next === INHERIT) return null;
  if (!("provider" in next)) return { model: next };
  return { model: next, runs: "headless" };
}

/** What follows the effort in the trigger: where a provider's model runs. */
export function runsSuffix(choice: TaskOperationChoice | null | undefined): string | null {
  return isProviderModel(choice) ? "Headless" : null;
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
