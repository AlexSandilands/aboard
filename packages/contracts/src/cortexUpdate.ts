import { z } from "zod";

// Whether a newer version of Cortex is out, and what its owner does to get it (docs/features/cortex.md#new-versions).

/**
 * What runs a Cortex, which decides how it is updated. Whatever starts the server says so in `brandEnv("RUN_BY")`; the
 * background service, which starts it in its own process, in its config.
 *
 * - `service`: the background service of the user's computer, installed by `install-runner.sh`.
 * - `docker`: the image, on a host of the owner's.
 * - `railway`: the image, on Railway.
 * - `desktop`: the desktop app, which brings its own Cortex and updates itself.
 * - `other`: anything else, such as `--cortex` in a terminal.
 * - `source`: a checkout, which has no release version to update from. Nothing says it: the version tells.
 */
export const CortexStarter = z.enum(["service", "docker", "railway", "desktop", "other"]);
export type CortexStarter = z.infer<typeof CortexStarter>;
export const CortexRunBy = z.enum([...CortexStarter.options, "source"]);
export type CortexRunBy = z.infer<typeof CortexRunBy>;

export const CortexRelease = z.object({
  /** `1.4.2`, without the tag's `v`. */
  version: z.string(),
  prerelease: z.boolean(),
  /** Its page, with the release notes. */
  url: z.string(),
  /** ISO 8601. */
  publishedAt: z.string(),
});
export type CortexRelease = z.infer<typeof CortexRelease>;

/** `GET /api/cortex-update`: `?insiders=1` counts pre-releases too, for a desktop app that takes them. */
export const CORTEX_UPDATE_PATH = "/api/cortex-update";
/** Query strings are text; anything but `1` is not asked for. */
export const CortexUpdateQuery = z.object({ insiders: z.string().optional() });
export const CortexUpdate = z.object({
  /** The running version. */
  version: z.string(),
  runBy: CortexRunBy,
  /** When GitHub last answered, ISO 8601; null when it hasn't yet, or this Cortex never asks. */
  checkedAt: z.string().nullable(),
  /** The newer version; null when there is none, or Check for new versions is off. */
  release: CortexRelease.nullable(),
  /** With `service`, the command that installs `release`, with the settings the service was installed with. */
  installCommand: z.string().nullable(),
});
export type CortexUpdate = z.infer<typeof CortexUpdate>;
