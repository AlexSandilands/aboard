// What Settings → Cortex says about new versions of Cortex (docs/features/cortex.md#new-versions).
import { type CortexUpdate, type DesktopUpdateState, isReleaseVersion } from "@repo/contracts";
import { agoText } from "~/components/desktop/desktopUpdate.logic";

/** Cortex asks at least once a day, so an older answer than this means that GitHub hasn't answered since. */
const STALE_MS = 2 * 24 * 60 * 60_000;

export interface CortexUpdateView {
  badge: { label: string; tone: "success" | "info" | "outline" } | null;
  /** The sentence beside the badge. */
  text: string;
}

export function cortexUpdateView(
  { runBy, checkedAt, release, upcoming }: CortexUpdate,
  { on, checking, now }: { /** Whether Check for new versions is on. */ on: boolean; checking: boolean; now: number },
): CortexUpdateView {
  if (runBy === "desktop") return { badge: null, text: "Updates with the desktop app, on the computer it runs on." };
  if (!on) return { badge: null, text: "Not checked while Check for new versions is off." };
  // An old answer says nothing about what is there by now.
  const fresh = checkedAt !== null && now - Date.parse(checkedAt) <= STALE_MS;
  const building = upcoming && fresh ? `v${upcoming.version} is out, but its files aren't all there yet.` : null;
  if (release) {
    const released = `v${release.version}, released ${agoText(Date.parse(release.publishedAt), now)}.`;
    return {
      badge: { label: "Update available", tone: "info" },
      text: building ? `${released} ${building}` : released,
    };
  }
  if (!checkedAt) {
    return checking
      ? { badge: { label: "Checking…", tone: "outline" }, text: "" }
      : {
          badge: null,
          text: "No answer from GitHub yet. Cortex asks a few minutes after it starts, then every hour until it gets one.",
        };
  }
  const checked = Date.parse(checkedAt);
  if (!fresh) {
    return { badge: null, text: `GitHub hasn't answered lately. Last checked ${agoText(checked, now)}.` };
  }
  if (building) return { badge: null, text: building };
  return { badge: { label: "Up to date", tone: "success" }, text: `Checked ${agoText(checked, now)}.` };
}

/** Whether Check now is there: where this Cortex asks GitHub itself, and isn't updating already. */
export const canCheckNow = ({ runBy, progress }: CortexUpdate, on: boolean): boolean =>
  on && !progress && runBy !== "desktop" && runBy !== "source";

/** An outcome is news for this long. A failure stays until the next try, as it says why this version still runs. */
const DONE_SHOWN_MS = 24 * 60 * 60_000;

export type UpdateProgressView = {
  title: string;
  /** Said under it. */
  text: string;
  waitingFor: string[];
  canCancel: boolean;
};

/**
 * An update of Cortex by itself that is under way (ADR 0057), or null. `away`: the server didn't answer the last time. While
 * an update goes, that is the restart, which nothing else can tell the page.
 */
export function updateProgressView(update: CortexUpdate, away: boolean): UpdateProgressView | null {
  const { version, progress } = update;
  if (!progress) return null;
  const hosted = isHosted(update);
  const to = `v${progress.version}`;
  if (away || progress.state === "restarting") {
    return {
      title: `Restarting with ${to}…`,
      text:
        "Cortex copies its data and starts again, mostly within a minute. This page carries on by itself. If " +
        `${to} doesn't start, v${version} comes back with your data, which can take some minutes.` +
        // The page can't tell a host that doesn't from an update that takes long.
        (hosted ? " If it stays away, start its container again: the update goes on from there." : ""),
      waitingFor: [],
      canCancel: false,
    };
  }
  if (progress.state === "downloading") {
    return { title: `Downloading ${to}…`, text: "Everything goes on as usual.", waitingFor: [], canCancel: true };
  }
  const { waitingFor } = progress;
  const runs = waitingFor.length === 1 ? "1 run" : `${waitingFor.length} runs`;
  return {
    title: waitingFor.length === 0 ? `Installing ${to}…` : `Waiting for ${runs} to end`,
    text: hosted
      ? `${to} is ready. Cortex starts nothing new itself until it is installed. Your machines go on.`
      : `${to} is ready. No new work starts on Cortex's computer until it is installed. Your other machines go on.`,
    waitingFor,
    canCancel: true,
  };
}

/** Whether an image runs it, on a host of any kind (ADR 0060). */
export const isHosted = ({ image }: Pick<CortexUpdate, "image">): boolean => image !== null;

/** Whether `release` was tried and needs an image that is newer than this one. */
const needsImage = ({ release, outcome }: CortexUpdate): boolean =>
  outcome?.needsImage === true && outcome.to === release?.version;

/**
 * How `release` is installed: with Update now, whose steps by hand are then another way that a hosted Cortex keeps, or by
 * hand alone, with why when that may surprise. Null without a release.
 */
export function updateWay(
  update: CortexUpdate,
): { button: boolean; steps: "none" | "other" | "only"; why: string | null } | null {
  const { release, updatesItself, image } = update;
  if (!release) return null;
  if (updatesItself && !needsImage(update)) return { button: true, steps: image ? "other" : "none", why: null };
  const why =
    image && !image.volume
      ? "Cortex can't install it by itself here: its data isn't on a volume, so the update would be lost with the container, as your boards would. Mount a volume at its data folder, or update the image:"
      : null;
  return { button: false, steps: "only", why };
}

/** Said beside the version when the image is of another one, which its tag and its host still name. */
export const imageNote = ({ version, image }: CortexUpdate): string | null =>
  image && image.version !== version
    ? `The image is still v${image.version}. Update now put v${version} on its volume, and it runs from there.`
    : null;

/** How the last update by itself ended, while that is worth saying. */
export function updateOutcomeView(
  update: CortexUpdate,
  now: number,
): { tone: "success" | "error" | "warning"; title: string; text: string | null } | null {
  const { outcome } = update;
  if (!outcome) return null;
  const { result, from, to, at, why, cameBack, dataLeft } = outcome;
  if (outcome.needsImage) {
    // A version after it may do without.
    if (!needsImage(update)) return null;
    return {
      tone: "warning",
      title: `v${to} needs a new image, so Cortex can't install it by itself. Nothing has changed.`,
      text: "Update the image this time, as below. Update now works again after that.",
    };
  }
  if (result === "done") {
    const ago = now - Date.parse(at);
    return ago > DONE_SHOWN_MS ? null : { tone: "success", title: `Updated from v${from} to v${to}.`, text: null };
  }
  const back = dataLeft ? "but not your data from before it" : "with your data from before it";
  return {
    tone: "error",
    title: `The update to v${to} didn't work. ${cameBack ? `v${from} is back, ${back}.` : "Nothing has changed."}`,
    // The server writes it to go on after a colon.
    text: why && why.charAt(0).toUpperCase() + why.slice(1),
  };
}

/** Whether this page came from another version than the Cortex it talks to now: it was open through an update. */
export const pageIsOld = ({ version }: CortexUpdate, page: string): boolean =>
  isReleaseVersion(page) && isReleaseVersion(version) && page !== version;

/**
 * What goes beside the app's own update of the Cortex it runs: null while it has none to install. A release that is only
 * told of has its notes as the main button already (`updateStatusView`).
 */
export function appUpdateOffer({ mode, status }: DesktopUpdateState): { notesButton: boolean } | null {
  if (mode === "disabled") return null;
  if (status === "ready") return { notesButton: true };
  return status === "available" ? { notesButton: false } : null;
}
