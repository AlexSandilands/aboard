import { isPassingError, type SailRun } from "@repo/contracts";
import { isTransientHostError } from "../integrations/git/gitHost.ts";
import { messageOf } from "../integrations/util.ts";
import type { Services } from "../services/types.ts";

// A review whose agent never started because of a passing error (docs/features/sail.md#passing-errors): the head stays
// open and Review PRs tries again by itself, up to its attempt limit.

/** What such a try leaves on its output, beside `retry`. */
const NOT_STARTED = "notStarted";

/** How long after such a try the next one waits, so a few aren't used up while the cause is still there. */
export const NOT_STARTED_RETRY_MS = 60_000;

/** The output of a try that hit a passing error before its agent started. */
export const NOT_STARTED_RETRY = { retry: true, [NOT_STARTED]: true };

/**
 * Whether the run failed on a passing error with no agent started: the runner records the model or the session right
 * before it starts one. After that a failure is the agent's, and trying again would pay for its work twice.
 */
export function failedBeforeAgent(services: Services, runId: string, error: unknown): boolean {
  if (!isPassingError(messageOf(error))) return false;
  const run = services.sail.run(runId);
  return run.model === null && run.sessionId === null;
}

/**
 * Whether the git host, asked about the PR before the agent starts, failed in a way that may pass: a passing error, or
 * the host's own (an internal error, `HTTP 5xx`). A used-up rate limit is the engine's to defer (rateLimitOf).
 */
export const hostReadMayPass = (error: unknown): boolean =>
  isPassingError(messageOf(error)) || isTransientHostError(error);

/** When the review may be tried again, from its tries newest first; null for at once. */
export function reviewRetryAt(tries: readonly SailRun[]): number | null {
  const newest = tries[0];
  if (newest?.output?.[NOT_STARTED] !== true) return null;
  return Date.parse(newest.finishedAt ?? newest.updatedAt) + NOT_STARTED_RETRY_MS;
}
