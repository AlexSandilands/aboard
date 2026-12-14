import { z } from "zod";
import { BRAND } from "./brand.ts";

// A machine's background service (docs/features/fleet.md#the-service): one process holding the runner and the local
// server, each switched on or off in a file in the runner's data dir. The desktop app reads it too, to use the
// service's local server rather than start its own.

/** The systemd user unit's name. */
export const SYSTEMD_UNIT = `${BRAND.id}-runner.service`;

/**
 * What the service's command ends with. A service file from before it held the local server too ends with `--runner`,
 * which runs the runner alone.
 */
export const SERVICE_FLAG = "--service";

/** In the runner's data dir. Missing: the defaults below. */
export const SERVICE_SWITCHES_FILE = "service.json";

export const ServicePart = z.enum(["runner", "server"]);
export type ServicePart = z.infer<typeof ServicePart>;

export const ServiceSwitches = z.object({
  runner: z.boolean().default(true),
  /** The board at the local address, for the user's own tasks. */
  server: z.boolean().default(false),
  /** Those switched off that end their runs rather than wait for them. */
  now: z.array(ServicePart).default([]),
});
export type ServiceSwitches = z.infer<typeof ServiceSwitches>;
