import {
  ApiErrorBody,
  HOSTED_RUNNER_JOIN_PATH,
  HOSTED_RUNNER_PATH,
  HostedRunnerStatus,
  type DesktopThisComputer,
  type DesktopUseThisComputerResult,
  type JoinHostedRunnerInput,
} from "@repo/contracts";
import type { ServerFetch } from "./boardServers.ts";

// Use this computer (docs/features/desktop.md#use-this-computer): a Cortex page makes a join code (ADR 0031) and hands it
// to the app, which asks the user in a dialog of its own and has this computer's server join its runner to that Cortex.
// The page never reaches this computer's server: the app makes both requests, with the local token, and joins only the
// Cortex address it keeps, whatever the page says.

/** What the dialog says. `confirm` is the label of the button that goes ahead. */
export interface ThisComputerQuestion {
  message: string;
  detail: string;
  confirm: string;
}

/**
 * This computer's runner where it isn't the one a local board hosts: the app's own, or the service's, when the app shows
 * a Cortex elsewhere (ownRunner.ts). It answers for itself and joins with `connect`.
 */
export interface RunnerBackend {
  read(): Promise<DesktopThisComputer>;
  join(cortexUrl: string, code: string): Promise<{ ok: true } | { ok: false; error: string }>;
}

export interface ThisComputerDeps {
  /** The runner to ask instead of the local board's hosted one; null or absent while the app shows a local board. */
  backend?: () => RunnerBackend | null;
  /** This computer's server API, or null while it isn't running. */
  localUrl: () => string | null;
  /** Why it isn't running, when it failed to start. */
  localProblem: () => string | null;
  /** With the local token; never sent anywhere but `localUrl`. */
  fetch: ServerFetch;
  /** The Cortex address the app keeps, as an origin. */
  cortexUrl: () => string | null;
  /** Shows the question in a native dialog; true when the user goes ahead. */
  ask: (question: ThisComputerQuestion) => Promise<boolean>;
}

const TIMEOUT_MS = 8_000;
/** Starting the runner and asking Cortex can take a while on a slow line. */
const JOIN_TIMEOUT_MS = 45_000;
/** A join code is eight characters with a dash; anything much longer isn't one, and isn't sent. */
const MAX_CODE = 40;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const stopped = (error: string): DesktopThisComputer => ({
  status: "stopped",
  instanceId: null,
  name: null,
  board: null,
  notConnected: null,
  error,
});

/** The runner's status as the page sees it: who it is, the board it works for, and nothing about this computer's server. */
export function thisComputerOf(status: HostedRunnerStatus): DesktopThisComputer {
  return {
    status: "ok",
    instanceId: status.instanceId,
    name: status.name,
    board: status.board ? { name: status.board.name, instanceId: status.board.instanceId } : null,
    notConnected: status.notConnected,
    error: status.state === "failed" ? status.error : null,
  };
}

/** The dialog's words, naming the Cortex by its address: the page can't put anything of its own in them. */
export function joinQuestion(
  cortexUrl: string,
  computer: DesktopThisComputer,
  ownRunner = false,
): ThisComputerQuestion {
  const host = new URL(cortexUrl).host;
  const stop = ownRunner
    ? "To stop, remove the machine on Cortex."
    : "To stop, switch to this computer's board and turn it off under Settings › Fleet › This machine, or remove the " +
      "machine on Cortex.";
  return {
    message: `Let ${host} run tasks on this computer?`,
    detail:
      `This computer's runner${computer.name ? ` (${computer.name})` : ""} joins the Cortex at ${cortexUrl}. Agents ` +
      `it starts there will work in folders on this computer, as you, with your logins.\n\n${stop}`,
    confirm: "Use this computer",
  };
}

async function errorOf(response: Response): Promise<string> {
  const body = ApiErrorBody.safeParse(await response.json().catch(() => null));
  return body.success ? body.data.error.message : `This computer's server answered ${response.status}.`;
}

export function createThisComputer(deps: ThisComputerDeps) {
  // One question at a time: a page that asks again while the dialog is open gets no second one.
  let asking = false;

  async function read(): Promise<DesktopThisComputer> {
    const own = deps.backend?.();
    if (own) return own.read();
    const url = deps.localUrl();
    if (!url) {
      // A sentence of its own for the page's row: the first line of why it failed to start, not the server's log after it.
      const why = deps.localProblem()?.split("\n")[0]?.trim().replace(/\.$/, "");
      return stopped(`This computer's server isn't running${why ? `: ${why}` : ""}.`);
    }
    try {
      const response = await deps.fetch(`${url}${HOSTED_RUNNER_PATH}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) return stopped(await errorOf(response));
      const status = HostedRunnerStatus.safeParse(await response.json().catch(() => null));
      return status.success
        ? thisComputerOf(status.data)
        : stopped("This computer's server is of another version: update the app.");
    } catch (error) {
      return stopped(`This computer's server didn't answer (${messageOf(error)}).`);
    }
  }

  async function use(code: unknown): Promise<DesktopUseThisComputerResult> {
    const cortexUrl = deps.cortexUrl();
    if (!cortexUrl) return { outcome: "failed", error: "The app has no Cortex address." };
    if (typeof code !== "string" || !code.trim() || code.length > MAX_CODE) {
      return { outcome: "failed", error: "That isn't a join code." };
    }
    if (asking) return { outcome: "failed", error: "The app is asking already: answer its dialog." };
    asking = true;
    try {
      const computer = await read();
      if (computer.status === "stopped") return { outcome: "failed", error: computer.error ?? "Not running." };
      if (computer.board) {
        return {
          outcome: "failed",
          error: `This computer already runs tasks for ${computer.board.name}, and a machine serves one board.`,
        };
      }
      const own = deps.backend?.();
      if (!(await deps.ask(joinQuestion(cortexUrl, computer, own != null)))) return { outcome: "declined" };
      if (own) {
        const joined = await own.join(cortexUrl, code.trim());
        return joined.ok
          ? { outcome: "joined", computer: await own.read() }
          : { outcome: "failed", error: joined.error };
      }
      const url = deps.localUrl();
      if (!url) return { outcome: "failed", error: "This computer's server stopped." };
      const response = await deps.fetch(`${url}${HOSTED_RUNNER_JOIN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: cortexUrl, code: code.trim() } satisfies JoinHostedRunnerInput),
        signal: AbortSignal.timeout(JOIN_TIMEOUT_MS),
      });
      if (!response.ok) return { outcome: "failed", error: await errorOf(response) };
      const status = HostedRunnerStatus.safeParse(await response.json().catch(() => null));
      return status.success
        ? { outcome: "joined", computer: thisComputerOf(status.data) }
        : { outcome: "joined", computer: await read() };
    } catch (error) {
      return { outcome: "failed", error: `This computer's server didn't answer (${messageOf(error)}).` };
    } finally {
      asking = false;
    }
  }

  return { read, use };
}
