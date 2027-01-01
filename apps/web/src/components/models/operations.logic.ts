// The model settings of the kinds of run: what each is, and the rows its picker offers. Each is on the page of what it is
// for (OpModelRow). Which model an operation runs on is the operation resolver (packages/contracts/src/operations.ts).
import {
  INHERIT,
  OPERATIONS,
  SAIL_IMPROVE_TITLE,
  type BoardOperationId,
  type ModelChoice,
  type OperationModels,
  type OperationSettings,
  PROVIDER_MODEL_HEADLESS,
} from "@repo/contracts";
import { inheritDetail } from "./choicePicker.logic";

/** What each operation is, in a line under its name. */
export const OPERATION_DESCRIPTIONS: Record<BoardOperationId, string> = {
  taskRun: `Sail's agent working on a task: Start planned tasks, Unstick and Orchestrate's restarts. ${PROVIDER_MODEL_HEADLESS}`,
  reviewer: "The subagent the implementing agent starts for a local review round.",
  boardReviewer: "The board's own read-only review, for a round no agent picks up.",
  prReview: "Review PRs: reads a pull request and posts its review on GitHub.",
  prFix: `Fix PRs: works on a pull request's failed checks, conflicts and review comments. ${PROVIDER_MODEL_HEADLESS}`,
  orchestrate: "Orchestrate's check over a project's work every few minutes.",
  improve: `${SAIL_IMPROVE_TITLE}: the weekly look back that suggests improvements to prompts and skills.`,
  issueImport: "Fills in a task pasted as a ticket or GitHub issue URL.",
};

/** The settings target of an operation's row, on whichever page has it. */
export const operationTarget = (op: BoardOperationId) => `agents.operations.${op}` as const;

/** The board's models without one operation's, so its default shows through. */
const withoutBoard = (settings: OperationSettings, op: BoardOperationId): OperationSettings => {
  const { [op]: _gone, ...rest } = settings.operationModels;
  return { ...settings, operationModels: rest };
};

/**
 * The rows a board-level picker offers above the tiers. Default (nothing saved) takes the operation's default. An
 * operation on a task whose default is a tier also offers the task's own model, saved as inherit; for the others,
 * inherit is what Default already is, so it isn't offered twice.
 */
export function boardPickerRows(
  op: BoardOperationId,
  settings: OperationSettings,
): {
  unset: { label: string; detail: string | null };
  inherit: { label: string; detail: string | null } | null;
} {
  const info = OPERATIONS[op];
  const unset = { label: "Default", detail: inheritDetail(op, {}, withoutBoard(settings, op)) };
  const inherit =
    info.taskScoped && info.default !== INHERIT
      ? { label: "The task's own model", detail: "Its label's or tier's" }
      : null;
  return { unset, inherit };
}

/** The value a board-level picker shows: what is saved, with inherit read as Default where that is what it means. */
export function boardPickerValue(op: BoardOperationId, models: OperationModels): ModelChoice | null {
  const saved = models[op] ?? null;
  if (saved === INHERIT && !(OPERATIONS[op].taskScoped && OPERATIONS[op].default !== INHERIT)) return null;
  return saved;
}

/** What saving a pick sends: null removes the board's setting, so the operation's default applies. */
export const boardUpdate = (
  op: BoardOperationId,
  next: ModelChoice | null,
): Partial<Record<BoardOperationId, ModelChoice | null>> => ({ [op]: next });
