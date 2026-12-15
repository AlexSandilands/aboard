import { join } from "node:path";
import {
  BRAND,
  DEFAULT_CORTEX_PORT,
  DEFAULT_RUNNER_PORT,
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
 * - `board`: this computer's board from before Cortex, until moving it into Cortex comes (#399).
 */
export const DESKTOP_SETUPS = ["this-computer", "elsewhere", "board"] as const;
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

/** The address of this computer's Cortex, which the app keeps as its Cortex address when This computer is chosen. */
export const localCortexUrl = (env: Env): string =>
  `http://127.0.0.1:${portOf(env[brandEnv("CORTEX_PORT")], DEFAULT_CORTEX_PORT)}`;

/** The process the app looks after for `setup`. */
export function managedServer(
  setup: DesktopSetup,
  { env, home, boardPort }: { env: Env; home: string; boardPort: number },
): ManagedServer {
  const runner = runnerPlace(env, home);
  switch (setup) {
    case "board":
      return {
        role: "board",
        port: boardPort,
        args: [],
        env: { [brandEnv("PORT")]: String(boardPort) },
        servicePart: "server",
        name: "server",
      };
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
          // The board's token: Cortex takes none, and would refuse to start with one.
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
  const installed = runs("runner") || runs("server") || runs("cortex");
  if (!installed) return [];
  if (setup === "this-computer" && !runs("cortex")) return [["service", "cortex", "on"]];
  // Elsewhere, and the old board kept after This computer: this computer's Cortex isn't the choice any more.
  if (setup !== "this-computer" && runs("cortex")) {
    return [
      ["service", "cortex", "off"],
      ["service", "runner", "on"],
    ];
  }
  return [];
}
