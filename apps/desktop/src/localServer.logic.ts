import { isAbsolute, join, relative } from "node:path";
import {
  BRAND,
  DEFAULT_CORTEX_PORT,
  DEFAULT_RUNNER_PORT,
  SERVER_LAUNCHER_NAME,
  brandEnv,
  localCortexEnv,
  type ServicePart,
  type ServerRole,
} from "@repo/contracts";

// Where the app's server runs, as the first run chose (docs/features/desktop.md#where-the-server-runs), and so which process of this
// computer's the app looks after. Pure, so it is tested without Electron; server.ts starts it.

/**
 * - `this-computer`: a Cortex on this computer, with `local` sign-in and this computer's runner inside it (ADR 0041).
 * - `elsewhere`: a Cortex on another machine or in the cloud; this computer runs its runner alone, joined to it.
 */
export const DESKTOP_SETUPS = ["this-computer", "elsewhere"] as const;
export type DesktopSetup = (typeof DESKTOP_SETUPS)[number];

type Env = Record<string, string | undefined>;

/** A process of this computer's that the app attaches to, or that it or the background service runs. */
export interface ManagedServer {
  role: ServerRole;
  port: number;
  /** After the bundle, as the server's own command line takes them. */
  args: string[];
  /** Set on top of the app's own environment; undefined removes a variable. */
  env: Env;
  /** The part of the background service that would run it instead (docs/features/fleet.md#the-service). */
  servicePart: ServicePart;
  /** What the app's messages call it. */
  name: string;
}

function portOf(value: string | undefined, fallback: number): number {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : fallback;
}

/** This computer's runner: its data dir and port, the service's and `<id>-server --runner`'s defaults. */
export function runnerPlace(env: Env, home: string): { home: string; port: number } {
  return {
    home: env[brandEnv("RUNNER_HOME")] || join(home, `.${BRAND.id}-runner`),
    port: portOf(env[brandEnv("RUNNER_PORT")], DEFAULT_RUNNER_PORT),
  };
}

/**
 * The data dir of this computer's board server from before Cortex: the one the Cortex the app starts reads its boards
 * from (`localCortexEnv`'s `BOARD_HOME`), so the first run offers the same folder.
 */
export const oldBoardPlace = (env: Env, home: string): string =>
  env[brandEnv("BOARD_HOME")] || env[brandEnv("HOME")] || join(home, `.${BRAND.id}`);

/** The address of this computer's Cortex, which the app keeps as its Cortex address when This computer is chosen. */
export const localCortexUrl = (env: Env): string =>
  `http://127.0.0.1:${portOf(env[brandEnv("CORTEX_PORT")], DEFAULT_CORTEX_PORT)}`;

/**
 * Why a sandbox shell (`pnpm sandbox --desktop`) would reach this computer's real Cortex or runner; null when both are
 * the sandbox's. The shell attaches to that Cortex and reads and joins the runner inside it, so the Cortex needs a port
 * of its own, and the runner one too, with its data dir in the sandbox's home. Each is named, never left to a default,
 * which is the user's.
 */
export function sandboxPlaceProblem(env: Env, sandboxHome: string): string | null {
  if (localCortexUrl(env) === localCortexUrl({})) {
    return `${brandEnv("CORTEX_PORT")} must be the sandbox's Cortex, not ${DEFAULT_CORTEX_PORT}`;
  }
  if (runnerPlace(env, sandboxHome).port === DEFAULT_RUNNER_PORT) {
    return `${brandEnv("RUNNER_PORT")} must be the sandbox's runner, not ${DEFAULT_RUNNER_PORT}`;
  }
  const runnerHome = env[brandEnv("RUNNER_HOME")] ?? "";
  const inside = relative(sandboxHome, runnerHome);
  if (!runnerHome || !inside || inside.startsWith("..") || isAbsolute(inside)) {
    return `${brandEnv("RUNNER_HOME")} must be a folder in the sandbox's home, not ${runnerHome || "unset"}`;
  }
  return null;
}

/** The process the app looks after for `setup`. */
export function managedServer(setup: DesktopSetup, { env, home }: { env: Env; home: string }): ManagedServer {
  const runner = runnerPlace(env, home);
  switch (setup) {
    case "this-computer": {
      const port = Number(new URL(localCortexUrl(env)).port);
      return {
        role: "cortex",
        port,
        args: [],
        env: {
          // Sign-in is `local`, set here and never left to its default, which is WorkOS (ADR 0041).
          ...localCortexEnv(env, runner),
          [brandEnv("PORT")]: String(port),
          // It is updated with the app, so it says so rather than ask for releases itself.
          [brandEnv("RUN_BY")]: "desktop",
          // A token is for a runner: Cortex takes none, and would refuse to start with one.
          [brandEnv("TOKEN")]: undefined,
        },
        servicePart: "cortex",
        name: "Cortex",
      };
    }
    case "elsewhere":
      return {
        role: "runner",
        port: runner.port,
        args: ["--runner"],
        env: { [brandEnv("HOME")]: runner.home, [brandEnv("PORT")]: String(runner.port) },
        servicePart: "runner",
        name: "runner",
      };
  }
}

/** `base` with `overrides` on top, where an override that is undefined removes the variable. */
export function withEnv(base: Env, overrides: Env): Env {
  const env: Env = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/**
 * The `<id>-server service …` commands that hand the background service over to `setup`, when it is installed and runs
 * something else on this computer's runner home: one Cortex or one runner there, never the app's beside the service's,
 * whose runner would find the home taken and not start. `runs` says whether a part is switched on (`serviceRuns`, which
 * is false everywhere when there is no service).
 */
export function serviceHandover(setup: DesktopSetup, runs: (part: ServicePart) => boolean): string[][] {
  const installed = runs("runner") || runs("cortex");
  if (!installed) return [];
  if (setup === "this-computer" && !runs("cortex")) return [["service", "cortex", "on"]];
  // Elsewhere: this computer's Cortex isn't the choice any more.
  if (setup === "elsewhere" && runs("cortex")) {
    return [
      ["service", "cortex", "off"],
      ["service", "runner", "on"],
    ];
  }
  return [];
}

/**
 * Why the app doesn't switch to the Cortex at `to`; null when it may. Choosing elsewhere switches the service's Cortex
 * off (`serviceHandover`), which would stop one a server move brought here (ADR 0043), or the user switched on, for every
 * board and machine that uses it. `ownUrl` is that Cortex's address, when it has one of its own (`serviceCortexUrl`):
 * going there stops nothing, as the switch then leaves the service alone.
 */
export function ownServerProblem(
  { setup, to, ownUrl }: { setup: DesktopSetup | null; to: string; ownUrl: string | null },
  runs: (part: ServicePart) => boolean,
): string | null {
  if (!runs("cortex") || to === ownUrl) return null;
  // This computer's own, which the user leaves by choosing another, as the first run says.
  if (setup !== "elsewhere" && ownUrl === null) return null;
  return (
    `This computer runs a server in the background${ownUrl ? `, at ${ownUrl}` : ""}. Switching to another would stop it for ` +
    "everyone who uses it. First move it to another computer, or switch it off here with " +
    `\`${SERVER_LAUNCHER_NAME} service cortex off\`.`
  );
}

/** What starting this computer's server answers when it followed the server where a move took it instead. */
export const FOLLOWED_MOVE = Symbol("followed the move");

/**
 * What the app does once this computer's start is done: show the server, or join the Cortex chosen; nothing when it
 * followed a move, which showed a page already (the address that didn't answer, or the server there, joined).
 */
export function afterLocalStart(started: unknown, setup: DesktopSetup | null): "show" | "join" | "nothing" {
  if (started === FOLLOWED_MOVE) return "nothing";
  return setup === "elsewhere" ? "join" : "show";
}
