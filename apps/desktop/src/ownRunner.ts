import { CONNECTION_PATH, OutwardStatus, type DesktopThisComputer } from "@repo/contracts";
import type { ServerFetch } from "./boardServers.ts";
import type { RunnerBackend } from "./thisComputer.ts";

// This computer's runner when the app shows a Cortex (docs/features/desktop.md#where-the-server-runs): the one inside the
// local Cortex, or the one the app (or the background service) runs alone for a Cortex elsewhere. It answers for itself
// at its own address, and joins a Cortex with `<id>-server connect`, which the app runs from its bundle, so the app and
// the command line keep the same connection file.

export interface OwnRunnerDeps {
  /** The runner's API, or null while it isn't running. */
  url: () => string | null;
  /** Why it isn't running, when it failed to start. */
  problem: () => string | null;
  fetch: ServerFetch;
  /** The runner's instance id, read from its data dir; null before it first started. */
  instanceId: () => string | null;
  /** `<id>-server connect …` on the runner's data dir. */
  connect: (args: string[]) => Promise<{ code: number | null; output: string }>;
  /** This computer's own Cortex, whose runner the app may move elsewhere: loopback alone could be a tunnel to another. */
  ownCortexUrl: string;
}

export interface OwnRunner extends RunnerBackend {
  /** Its connection as it says, or why it can't be asked. */
  connection(): Promise<Asked>;
  /** Whether it is connected to the Cortex at `cortexUrl` now. */
  worksFor(cortexUrl: string): Promise<boolean>;
  /**
   * Joins it to the Cortex at `cortexUrl` with a code `makeCode` makes there, unless it works for it already. One that
   * works for this computer's own Cortex (after the first run's choice changed) stops doing so first; one that works for
   * another Cortex elsewhere is left alone. Resolves to what happened, in a sentence, or null when it joined or had.
   */
  joinCortex(cortexUrl: string, makeCode: () => Promise<string>): Promise<string | null>;
  /**
   * Stops it working for the Cortex at `cortexUrl`, which the user just chose to leave, so that the next one (this
   * computer's own, or another elsewhere) gets it. One working for any other Cortex is left alone. Resolves to what went
   * wrong, in a sentence, or null.
   */
  leaveCortex(cortexUrl: string): Promise<string | null>;
  /**
   * The server it works for, when that is neither this computer's own Cortex nor `leaving` (the Cortex elsewhere the
   * user is moving off, which the switch ends anyway): this computer's Cortex would start no runner beside it.
   */
  worksElsewhere(leaving: string | null): Promise<string | null>;
}

/**
 * How a try to join this computer's runner to a Cortex elsewhere went. `failed` is before Cortex made a code: this
 * computer's runner or Cortex didn't answer as it should.
 */
export type JoinTry = "done" | "signedOut" | "unreachable" | "notAllowed" | "failed";

/**
 * Whether the app tries again by itself. While it isn't allowed to manage Cortex (ADR 0051) it does until it is, which can
 * be hours later: a try in between that fails, as a laptop wakes before its network does, doesn't end the wait
 * (`awaitingYes`). A wait for the network alone does end at such a failure, which may never clear. Not once a code was
 * made: a join that failed would make a new one each time.
 */
export const triesJoiningAgain = (tried: JoinTry, awaitingYes: boolean): boolean =>
  tried === "notAllowed" || tried === "unreachable" || (tried === "failed" && awaitingYes);

type Asked = { ok: true; status: OutwardStatus } | { ok: false; error: string };

const TIMEOUT_MS = 8_000;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const originOf = (url: string | null): string | null => {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
};

/** The last line `connect` printed, which says why it didn't. */
const lastLine = (output: string): string => output.split("\n").findLast(Boolean) ?? "The runner couldn't join.";

const stopped = (error: string, instanceId: string | null): DesktopThisComputer => ({
  status: "stopped",
  // Which of the machines it is stays known while its server restarts, which its page may be showing.
  instanceId,
  name: null,
  board: null,
  notConnected: null,
  error,
});

/** The runner's own status as Use this computer shows it. */
export function ownRunnerView(status: OutwardStatus, instanceId: string | null): DesktopThisComputer {
  const down = status.board && status.state !== "connected";
  return {
    status: "ok",
    instanceId,
    name: null,
    board: status.board ? { name: status.board.name, instanceId: status.board.instanceId } : null,
    notConnected: down ? (status.error ?? "Connecting.") : null,
    error: null,
  };
}

export function createOwnRunner(deps: OwnRunnerDeps): OwnRunner {
  async function connection(): Promise<Asked> {
    const url = deps.url();
    if (!url) {
      const why = deps.problem()?.split("\n")[0]?.trim().replace(/\.$/, "");
      return { ok: false, error: `This computer's runner isn't running${why ? `: ${why}` : ""}.` };
    }
    try {
      const response = await deps.fetch(`${url}${CONNECTION_PATH}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) return { ok: false, error: `This computer's runner answered ${response.status}.` };
      const status = OutwardStatus.safeParse(await response.json().catch(() => null));
      return status.success
        ? { ok: true, status: status.data }
        : { ok: false, error: "This computer's runner is of another version: update the app." };
    } catch (error) {
      return { ok: false, error: `This computer's runner didn't answer (${messageOf(error)}).` };
    }
  }

  async function read(): Promise<DesktopThisComputer> {
    const asked = await connection();
    return asked.ok ? ownRunnerView(asked.status, deps.instanceId()) : stopped(asked.error, deps.instanceId());
  }

  async function join(cortexUrl: string, code: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const { code: exit, output } = await deps.connect([cortexUrl, code]);
    // Joined once the credential is kept, which it says, even when the runner hasn't connected with it yet.
    return exit === 0 || output.includes("from now on") ? { ok: true } : { ok: false, error: lastLine(output) };
  }

  async function joinCortex(cortexUrl: string, makeCode: () => Promise<string>): Promise<string | null> {
    const asked = await connection();
    if (!asked.ok) return asked.error;
    const { status } = asked;
    if (status.board) {
      if (originOf(status.url) === originOf(cortexUrl)) return null;
      // This computer's own Cortex, which the app no longer shows: the runner moves to the one it does.
      const own = originOf(deps.ownCortexUrl);
      if (originOf(status.url) !== own || originOf(cortexUrl) === own) {
        return `This computer's runner runs tasks for ${status.board.name}, and a machine serves one Cortex.`;
      }
      const stop = await deps.connect(["stop"]);
      if (stop.code !== 0) return lastLine(stop.output);
    }
    let code: string;
    try {
      code = await makeCode();
    } catch (error) {
      return `Cortex didn't make a code for this computer (${messageOf(error)}).`;
    }
    const joined = await join(cortexUrl, code);
    return joined.ok ? null : joined.error;
  }

  async function worksFor(cortexUrl: string): Promise<boolean> {
    const asked = await connection();
    if (!asked.ok || !asked.status.board || asked.status.state !== "connected") return false;
    return originOf(asked.status.url) === originOf(cortexUrl);
  }

  /** Where the runner connects to, from its own API, or while it isn't answering from its connection file. */
  async function connectedTo(): Promise<string | null> {
    const asked = await connection();
    if (asked.ok) return asked.status.board ? asked.status.url : null;
    // `connect status` reads the file, which is what a runner started later would use, and prints "Board: <name> at <url>".
    const { output } = await deps.connect(["status"]);
    return /^Board: .* at (\S+)$/m.exec(output)?.[1] ?? null;
  }

  async function leaveCortex(cortexUrl: string): Promise<string | null> {
    const url = await connectedTo();
    if (!url || originOf(url) !== originOf(cortexUrl)) return null;
    const stop = await deps.connect(["stop"]);
    return stop.code === 0 ? null : lastLine(stop.output);
  }

  async function worksElsewhere(leaving: string | null): Promise<string | null> {
    const url = await connectedTo();
    const origin = originOf(url);
    if (!url || origin === originOf(deps.ownCortexUrl) || (leaving !== null && origin === originOf(leaving)))
      return null;
    return url;
  }

  return { read, join, connection, worksFor, joinCortex, leaveCortex, worksElsewhere };
}
