import { z } from "zod";
import { BRAND, BRAND_REPOSITORY, brandEnv } from "../brand.ts";

// A machine's background service (docs/features/fleet.md#the-service): one process holding the runner and this
// computer's Cortex, each switched on or off in a file in the runner's data dir. The desktop app reads it too, to use the
// service's server rather than start its own.

/** The systemd user unit's name. */
export const SYSTEMD_UNIT = `${BRAND.id}-runner.service`;

/** The label of the launchd agent on a Mac, which is also its plist's name in `~/Library/LaunchAgents`. */
export const LAUNCHD_LABEL = `${BRAND.id}.runner`;

/**
 * What the service's command ends with. A service file from before it held more than the runner ends with `--runner`,
 * which runs the runner alone.
 */
export const SERVICE_FLAG = "--service";

/**
 * What the server's Node is started with: new objects get 12 MB instead of 48, which a server that mostly waits never
 * needs and would still keep (docs/architecture.md#memory). On the command line, not in `NODE_OPTIONS`, which the
 * agents it starts would inherit.
 */
export const SERVER_NODE_FLAGS = ["--max-semi-space-size=4"] as const;

/** In the runner's data dir. Missing: the defaults below. */
export const SERVICE_SWITCHES_FILE = "service.json";

/**
 * In the runner's data dir: the service's Cortex stopped because the whole server moved to `url` (ADR 0043). The
 * desktop app, which may be attached to that Cortex or closed at the time, follows it there and then removes the file.
 */
export const SERVER_MOVED_FILE = "server-moved.json";

/**
 * In the runner's data dir, private: how a Cortex a server move brought to this machine signs in, and its address
 * (`publicUrl`). The desktop app reads the address alone, to tell that Cortex from one on another computer.
 */
export const CORTEX_SIGN_IN_FILE = "cortex-sign-in.json";

export const ServiceMovedNotice = z.object({ url: z.url().max(300), at: z.string() });
export type ServiceMovedNotice = z.infer<typeof ServiceMovedNotice>;

export const ServicePart = z.enum(["runner", "cortex"]);
export type ServicePart = z.infer<typeof ServicePart>;

// A file from before the board server was gone may still name its part, `server`: the switch is dropped with the other
// unknown keys, and its part from `now` here. Its boards are read by this computer's Cortex, which it doesn't
// switch on: that is the user's choice, and the runner it ran beside goes on as it was.
const knownParts = (parts: string[]): ServicePart[] =>
  parts.filter((part): part is ServicePart => ServicePart.safeParse(part).success);

export const ServiceSwitches = z.object({
  runner: z.boolean().default(true),
  /**
   * This computer's Cortex, with `local` sign-in and this computer's runner inside it (ADR 0041). While it is on, the
   * `runner` switch is moot: the runner runs in Cortex's process, so the service starts no other on its data dir.
   */
  cortex: z.boolean().default(false),
  /** Those switched off that end their runs rather than wait for them. */
  now: z.array(z.string()).transform(knownParts).default([]),
});
export type ServiceSwitches = z.infer<typeof ServiceSwitches>;

/** Whether the service runs the runner by itself: switched on, and not inside the local Cortex. */
export const standaloneRunner = (switches: Pick<ServiceSwitches, "runner" | "cortex">): boolean =>
  switches.runner && !switches.cortex;

/**
 * The bundled server's command behind the desktop app's switch Keep this computer connected when the app is closed (ADR
 * 0058, apps/server/src/osService/keepConnected.ts). Not in the usage: `service` is the user's own. The last line it
 * prints is a `KeepConnectedReply`.
 */
export const KEEP_CONNECTED_COMMAND = "keep-connected";

export const KeepConnectedReply = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    /** `fetch`: the launcher of the release that is in place, which the service is to run. */
    launcher: z.string().optional(),
  }),
  z.object({
    ok: z.literal(false),
    /** In a sentence, for the page. */
    why: z.string(),
  }),
]);
export type KeepConnectedReply = z.infer<typeof KeepConnectedReply>;

type Env = Record<string, string | undefined>;

/**
 * The environment this computer's Cortex starts with, from the one given: the cortex role, `local` sign-in, its own
 * `CORTEX_*` data dir, port and bind, and this computer's runner on `runner`'s data dir and port. Whatever starts the
 * local Cortex uses it (the service, `<id>-server --cortex`, the desktop app), so none of them leaves sign-in to a
 * default, which is WorkOS (ADR 0041). The data dir `HOME` named, the board server's before Cortex, becomes `BOARD_HOME`,
 * where the Cortex looks for boards to bring in. A proxy or a token set in it still refuses to start: `local` can't see past one.
 */
export function localCortexEnv(env: Env, runner: { home: string; port: number }): Env {
  const named = (name: string) => env[brandEnv(`CORTEX_${name}`)];
  return {
    ...env,
    [brandEnv("ROLE")]: "cortex",
    [brandEnv("SIGN_IN")]: "local",
    [brandEnv("LOCAL_RUNNER")]: "on",
    [brandEnv("HOME")]: named("HOME"),
    [brandEnv("PORT")]: named("PORT"),
    [brandEnv("BIND")]: named("BIND"),
    [brandEnv("RUNNER_HOME")]: runner.home,
    [brandEnv("RUNNER_PORT")]: String(runner.port),
    // The old board server's data dir, which the Cortex reads to bring its boards in: where `HOME` put it.
    [brandEnv("BOARD_HOME")]: env[brandEnv("BOARD_HOME")] || env[brandEnv("HOME")],
  };
}

/** The guide to hosting Cortex in the cloud, which the first run points to; null when the product isn't on GitHub. */
export const HOSTING_GUIDE_URL: string | null = BRAND_REPOSITORY
  ? `https://github.com/${BRAND_REPOSITORY.owner}/${BRAND_REPOSITORY.repo}/blob/main/docs/guide/hosting.md`
  : null;
