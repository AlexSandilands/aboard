import { CortexBusyReply, RunnerHoldReply } from "@repo/contracts";
import type { ServerFetch } from "./boardServers.ts";

// What Keep this computer connected when the app is closed decides beside the switch itself (keepConnected.ts):
// docs/features/desktop.md#when-the-app-is-closed.

/**
 * What still runs, and the agents among it. `gone`: no runner answers, so none has work. `tooOld`: a service from before it
 * could be asked. `updating`: it is replacing itself.
 */
export type HoldAnswer = { work: number; agents: number } | "gone" | "tooOld" | "updating";

/** Nothing listens there. Anything else that fails says nothing about whether something runs. */
const refused = (error: unknown): boolean => error instanceof Error && error.message.includes("ERR_CONNECTION_REFUSED");

/** What a server here answers to `path`; null when none runs. */
async function ask(fetch: ServerFetch, url: string, method: string, timeoutMs: number): Promise<Response | null> {
  try {
    return await fetch(url, { method, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (refused(error)) return null;
    throw error;
  }
}

/** Holds new work off the runner at `url` (`RUNNER_HOLD_PATH`) and says what still runs there. */
export async function holdRunner(fetch: ServerFetch, url: string, timeoutMs: number): Promise<HoldAnswer> {
  const response = await ask(fetch, url, "PUT", timeoutMs);
  if (!response) return "gone";
  if (response.status === 404) return "tooOld";
  if (!response.ok) throw new Error(`it answered ${response.status}`);
  const { updating, ...running } = RunnerHoldReply.parse(await response.json());
  return updating ? "updating" : running;
}

/** What the Cortex at `url` (`CORTEX_BUSY_PATH`) is in the middle of; null when none runs, and for one too old to say. */
export async function cortexBusy(fetch: ServerFetch, url: string, timeoutMs: number): Promise<CortexBusyReply | null> {
  const response = await ask(fetch, url, "GET", timeoutMs);
  if (!response || response.status === 404) return null;
  if (!response.ok) throw new Error(`Cortex answered ${response.status}`);
  return CortexBusyReply.parse(await response.json());
}

/** Looks in a row without an answer before the service's server counts as gone: a busy one answers late. */
const GONE_LOOKS = 2;

/**
 * Notices that the service's server, which the app is attached to, was switched off outside the app. `attached` is null
 * while there is nothing to look at: the service is on, or a server is being started or stopped.
 */
export function createServiceWatch(deps: {
  attached: () => { url: string } | null;
  answers: (url: string) => Promise<boolean>;
  /** Starts the app's own server instead. */
  replace: () => Promise<void>;
}): () => Promise<void> {
  let unanswered = 0;
  return async () => {
    const server = deps.attached();
    if (!server) {
      unanswered = 0;
      return;
    }
    unanswered = (await deps.answers(server.url)) ? 0 : unanswered + 1;
    if (unanswered < GONE_LOOKS || deps.attached() !== server) return;
    unanswered = 0;
    await deps.replace();
  };
}
