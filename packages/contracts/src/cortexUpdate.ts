import { z } from "zod";
import { isPrereleaseVersion } from "./releases.ts";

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

/** One that is out, but too new to install yet: its files and image may still be on their way. */
export const UpcomingCortexRelease = CortexRelease.extend({
  /** From when it is offered, ISO 8601. */
  installableAt: z.string(),
});
export type UpcomingCortexRelease = z.infer<typeof UpcomingCortexRelease>;

/** `GET /api/cortex-update`: `?insiders=1` counts pre-releases too, for a desktop app that takes them. */
export const CORTEX_UPDATE_PATH = "/api/cortex-update";
/** `POST`: asks GitHub for new versions now, and answers as `GET` on the path above does, with the same query. */
export const CORTEX_UPDATE_CHECK_PATH = `${CORTEX_UPDATE_PATH}/check`;
/**
 * `GET`: what Cortex itself is in the middle of that a restart would cut off, for the desktop app that is about to hand it over
 * (ADR 0058). What runs on this computer's machine is `RUNNER_HOLD_PATH`'s to say.
 */
export const CORTEX_BUSY_PATH = "/api/cortex-busy";
export const CortexBusy = z.object({
  /** In a sentence. */
  why: z.string(),
  /** Whether it ends by itself before long, so that it can be waited for. A server move takes its owner, and up to a week. */
  passes: z.boolean(),
});
export type CortexBusy = z.infer<typeof CortexBusy>;
export const CortexBusyReply = z.object({
  /** Null when Cortex can stop. */
  busy: CortexBusy.nullable(),
  /**
   * What runs on this computer or in Cortex itself, as an update waits for it. More than the runner knows of: Cortex merges and
   * looks after pull requests by itself, and work may be on its way to the runner.
   */
  work: z.number().int().nonnegative(),
});
export type CortexBusyReply = z.infer<typeof CortexBusyReply>;

/** Query strings are text; anything but `1` is not asked for. */
export const CortexUpdateQuery = z.object({ insiders: z.string().optional() });
/** How far an update of Cortex by itself is (ADR 0057). Once it restarts, only the page can say so: the server is away. */
export const CortexUpdateProgress = z.object({
  /** `waiting`: the release is ready, and this computer's work has to end first. Until `restarting` it can be cancelled. */
  state: z.enum(["downloading", "waiting", "restarting"]),
  /** The version it goes to. */
  version: z.string(),
  /** While it waits: each run or other work it waits for, in a line. */
  waitingFor: z.array(z.string()),
});
export type CortexUpdateProgress = z.infer<typeof CortexUpdateProgress>;

/** How the last update of Cortex by itself ended. It is written by one version and read by another: only add to it. */
export const CortexUpdateOutcome = z.object({
  result: z.enum(["done", "failed"]),
  from: z.string(),
  to: z.string(),
  /** ISO 8601. */
  at: z.string(),
  /** Why it failed. */
  why: z.string().nullable(),
  /** `failed` once the new version had been started: the old one came back, and the data with it unless `dataLeft`. */
  cameBack: z.boolean(),
  /** With `cameBack`: the copy wasn't whole any more, so the data is as the new version left it. */
  dataLeft: z.boolean().optional(),
  /** `failed` as the image is too old to start `to` (ADR 0060): its owner sets a new one, and pressing again is no use. */
  needsImage: z.boolean().optional(),
});
export type CortexUpdateOutcome = z.infer<typeof CortexUpdateOutcome>;

/** `POST /api/cortex-update` starts it, `DELETE` cancels it. The version is the one the page offered. */
export const StartCortexUpdateInput = z.object({ version: z.string().min(1).max(100) });
export type StartCortexUpdateInput = z.infer<typeof StartCortexUpdateInput>;

export const CortexUpdate = z.object({
  /** The running version. */
  version: z.string(),
  runBy: CortexRunBy,
  /** When GitHub last answered, ISO 8601; null when it hasn't yet, or this Cortex never asks. */
  checkedAt: z.string().nullable(),
  /** The newer version; null when there is none, or Check for new versions is off. */
  release: CortexRelease.nullable(),
  /** One newer than `release`, or than the running version without it, that can't be installed yet; null when there is none. */
  upcoming: UpcomingCortexRelease.nullable(),
  /** With `service`, the command that installs `release`, with the settings the service was installed with. */
  installCommand: z.string().nullable(),
  /** Whether it can update itself (Update now): a background service the install script installed, or the image with a volume. */
  updatesItself: z.boolean(),
  /**
   * In the image: its own version, which isn't the running one after an update by itself, and whether the data is on a volume,
   * without which an update would be lost with the container. Null for a Cortex no image runs.
   */
  image: z.object({ version: z.string(), volume: z.boolean() }).nullable(),
  /** The update under way, or null. */
  progress: CortexUpdateProgress.nullable(),
  /** How the last one ended, while it still says something about the running version. */
  outcome: CortexUpdateOutcome.nullable(),
  /** With `railway`, the service's page there, where it is updated; null when Railway doesn't say which it is. */
  hostUrl: z.string().nullable(),
});
export type CortexUpdate = z.infer<typeof CortexUpdate>;

export interface UpdateStep {
  /** What is between backticks is code. */
  text: string;
  command?: string;
  link?: { label: string; href: string };
}

const COMPOSE = "docker compose pull && docker compose up -d";

/** How to install `update.release` on the kind of host it runs on, after the backup every one of them starts with. */
export function updateSteps({ runBy, version, release, installCommand, hostUrl }: CortexUpdate): UpdateStep[] {
  if (!release) return [];
  const tag = `\`:${release.version}\``;
  // `latest` is never a pre-release, so an image that is one, or is to be, names its version.
  const named = release.prerelease
    ? `to ${tag}: \`latest\` is never a pre-release`
    : isPrereleaseVersion(version)
      ? `to \`:latest\`, or to ${tag} to stay on that version`
      : null;
  switch (runBy) {
    case "service":
      return [
        {
          text: "On the computer Cortex runs on, run this in a terminal. It installs the new version and restarts Cortex, which ends the agents running on that computer, so let them finish first.",
          ...(installCommand ? { command: installCommand } : {}),
        },
      ];
    case "docker":
      return [
        {
          text: named
            ? `In your Compose file, change the image's tag ${named}.`
            : `If your Compose file names a version, change it to ${tag}. With \`latest\` there is nothing to change.`,
        },
        { text: "In that file's folder, run:", command: COMPOSE },
      ];
    case "railway":
      return [
        {
          text: named
            ? `On Railway, under the service's Settings → Source, change the image's tag ${named}.`
            : `On Railway, redeploy the service. If its image names a version, under Settings → Source, change that to ${tag} instead.`,
          ...(hostUrl ? { link: { label: "Open the service on Railway", href: hostUrl } } : {}),
        },
      ];
    case "other":
      return [{ text: "Install it the way you installed this version. The release page has its files." }];
    // The app updates its own, and a build from source has no release to go to.
    case "desktop":
    case "source":
      return [];
  }
}
