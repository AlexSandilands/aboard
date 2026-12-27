// What the Add machine window says while a machine joins with a code, and what replacing a wiped one means for its tasks
// (docs/features/fleet.md#joining-with-a-code).
import {
  FLEET_CONNECT_PATH,
  FLEET_JOIN_PATH,
  runnerConnectCommand,
  runnerInstallCommand,
  type FleetResponse,
  type JoinAddress,
  type JoinCodeStatus,
  type Machine,
  type TaskSummary,
} from "@repo/contracts";

export type JoinStep =
  | { kind: "waiting" }
  /** The code was used, and the machine hasn't connected yet. */
  | { kind: "taken"; name: string }
  /** The code is no good any more, with why. */
  | { kind: "ended"; text: string }
  | { kind: "joined"; name: string; again: boolean; machine: Machine | null };

export function joinStep(
  { status, gone }: { status: JoinCodeStatus | null; gone: boolean },
  machines: readonly Machine[],
): JoinStep {
  if (gone) return { kind: "ended", text: "The board was restarted, which cancels its codes." };
  const used = status?.machine;
  if (status?.state === "joined" && used) {
    const machine = machines.find((m) => m.id === used.id) ?? null;
    return { kind: "joined", name: machine?.name ?? used.name, again: used.again, machine };
  }
  if (status?.state === "taken" && used) return { kind: "taken", name: used.name };
  if (status?.state === "expired") return { kind: "ended", text: "The code has expired. Nobody used it." };
  if (status?.state === "cancelled") {
    return { kind: "ended", text: "The code was cancelled. A newer one may have been made in another window." };
  }
  return { kind: "waiting" };
}

/** "9:41" until `expiresAt`; never below zero, for a clock that is ahead of the board's. */
export function countdown(expiresAt: string, now: Date): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(expiresAt) - now.getTime()) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * The address a machine can connect to, from what is typed: a full URL, or a bare address given `http://`, as its
 * origin, which `connect` takes. Null when it is neither.
 */
export function joinUrlFrom(typed: string): string | null {
  const text = typed.trim();
  if (text === "") return null;
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `http://${text}`);
    return url.hostname ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Whether a code would be of use: the board has to answer at the address. One that listens on its own computer only
 * still does through an https address put in front of it.
 */
export const canJoinAt = (url: string | null, address: JoinAddress): url is string =>
  url !== null && (address.listens || url.startsWith("https:"));

export interface ReplacedTasks<T> {
  /** They go on in the new install's hands, from what was last pushed. */
  started: T[];
  /** They come back to the board, and stay set to run there. */
  planned: T[];
}

/** What becomes of the tasks the machine `machineId` holds once a new install takes its place. */
export function replacedTasks<T extends Pick<TaskSummary, "hold" | "status">>(
  tasks: readonly T[],
  machineId: string,
): ReplacedTasks<T> {
  const held = tasks.filter((task) => task.hold?.machineId === machineId && task.status !== "done");
  const started = held.filter((task) => task.status === "in_progress" || task.status === "review");
  return { started, planned: held.filter((task) => !started.includes(task)) };
}

/** The paths an https proxy forwards to this server, and nothing else: the ones a machine calls, under `base`. */
export const proxyPaths = (base: string): [string, string] => [
  `${base}${FLEET_CONNECT_PATH}`,
  `${base}${FLEET_JOIN_PATH}`,
];

export interface JoinCommands {
  /** Installs the runner where it is missing, and joins. Null for a server with no release to install: run from source. */
  install: string | null;
  /** Joins a machine that has the runner. */
  connect: string;
}

/** The commands to run on the machine: only with a code, at an address it can reach (`canJoinAt`). */
export function joinCommands(
  url: string | null,
  fleet: Pick<FleetResponse, "joinAddress" | "version" | "releaseAvailable" | "releaseUrl">,
  code: { code: string } | null,
  base: string,
): JoinCommands | null {
  if (!code || !canJoinAt(url, fleet.joinAddress)) return null;
  const join = { url: `${url}${base}`, code: code.code };
  return {
    install: fleet.releaseAvailable
      ? // The server's version, not this page's: a tab stays open across an update of the server.
        runnerInstallCommand(fleet.version, { baseUrl: fleet.releaseUrl, join })
      : null,
    connect: runnerConnectCommand(join),
  };
}
