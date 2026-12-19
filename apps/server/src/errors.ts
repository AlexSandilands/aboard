import { taskLabel } from "@repo/contracts";
import type { ApiErrorCode } from "@repo/contracts";

/** Typed domain error. HTTP routes and MCP tools map it to a response; anything else is INTERNAL. */
export class AppError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const notFound = (what: string, id: string) => new AppError("NOT_FOUND", `${what} not found: ${id}`);

/** A task in the trash: its number still belongs to it, so a reference to it never reaches another task. */
export const deletedError = (task: { number: number }) =>
  new AppError("NOT_FOUND", `Task ${taskLabel(task)} was deleted; the user can restore it from the trash (Settings)`);

export const planRequired = (taskNumber: number | string) =>
  new AppError(
    "PLAN_REQUIRED",
    `Task #${taskNumber} has no plan. Only Backlog tasks may exist without a plan — add at least one plan step (set_plan) before moving it out of Backlog.`,
  );

/**
 * What Cortex answers for anything that needs a computer (ADR 0025, 0041), in the cloud or on this one. `feature` starts the sentence:
 * "Starting an agent session". `hint` says what to do where a connected machine can do it.
 */
export const needsRunner = (feature: string, hint = "") =>
  new AppError(
    "NEEDS_RUNNER",
    `${feature} needs a runner. Cortex has no project folders, terminals or agents of its own, wherever it runs.${hint && ` ${hint}`}`,
  );

export function httpStatusFor(code: ApiErrorCode): 400 | 404 | 409 | 422 | 500 {
  switch (code) {
    case "NOT_FOUND":
      return 404;
    case "VALIDATION":
      return 400;
    case "CONFLICT":
    // Not 501, which a browser or proxy may cache: what is refused today works once a runner can do it.
    case "NEEDS_RUNNER":
    case "NEEDS_APPROVAL":
      return 409;
    case "PLAN_REQUIRED":
      return 422;
    case "INTERNAL":
      return 500;
  }
}
