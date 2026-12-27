// What Settings → Cortex says about new versions of Cortex (docs/features/cortex.md#new-versions).
import { type CortexUpdate, isPrereleaseVersion } from "@repo/contracts";
import { agoText } from "~/components/desktop/desktopUpdate.logic";

export interface CortexUpdateView {
  badge: { label: string; tone: "success" | "info" | "outline" } | null;
  /** The sentence beside the badge. */
  text: string;
}

export function cortexUpdateView(
  { runBy, checkedAt, release }: CortexUpdate,
  { on, checking, now }: { /** Whether Check for new versions is on. */ on: boolean; checking: boolean; now: number },
): CortexUpdateView {
  if (runBy === "desktop") return { badge: null, text: "Updates with the desktop app, on the computer it runs on." };
  if (!on) return { badge: null, text: "Not checked while Check for new versions is off." };
  if (release) {
    return {
      badge: { label: "Update available", tone: "info" },
      text: `v${release.version}, released ${agoText(Date.parse(release.publishedAt), now)}.`,
    };
  }
  if (!checkedAt) {
    return checking
      ? { badge: { label: "Checking…", tone: "outline" }, text: "" }
      : { badge: null, text: "Not checked yet. It checks a few minutes after Cortex starts." };
  }
  return { badge: { label: "Up to date", tone: "success" }, text: `Checked ${agoText(Date.parse(checkedAt), now)}.` };
}

export interface UpdateStep {
  /** What is between backticks is code. */
  text: string;
  command?: string;
}

const COMPOSE = "docker compose pull && docker compose up -d";

/** How to install `update.release` on the kind of host it runs on, after the backup every one of them starts with. */
export function updateSteps({ runBy, version, release, installCommand }: CortexUpdate): UpdateStep[] {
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
          text: "On the computer Cortex runs on, run this in a terminal. It installs the new version and restarts Cortex.",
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
