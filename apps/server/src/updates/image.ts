import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { BRAND, isNewerVersion } from "@repo/contracts";
import { BOARD_DB_FILE } from "../boards/onDisk.ts";
import type { BoardSummary } from "../boards/types.ts";
import { dataFolderInUse, dataIsNewer } from "../dataFolder.ts";
import { removeDurably } from "../durableFile.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import { releasesIn, type ReleaseInstall, type ReleaseInstallDeps } from "../releaseInstall.ts";
import { dropCopy, takenUp } from "./copy.ts";
import { runsOn } from "./imageLevel.ts";
import type { UpdateMark } from "./mark.ts";
import { createUpdateSteps, type OwnUpdate, type UpdateSteps } from "./steps.ts";
import { TRIAL_STARTS } from "./trial.ts";

// The update of a Cortex the image runs (ADR 0060): releases on its volume, which the image's entry point starts instead of
// its own server. The server's side asks for an update and says how its trial went; the entry point's does the rest between
// two servers. The two are often different versions, so what they tell each other through files is only ever added to.

/** In the data folder: `releases/`, `current` and `update/`, as in a background service's install. */
const INSTALL_FOLDER = "install";

export const imageInstallRoot = (dataDir: string): string => join(dataDir, INSTALL_FOLDER);

/** What a release takes, unpacked without its Node, and its download: some 75 MB, both there for a moment. */
const RELEASE_BYTES = 150 * 1024 ** 2;

interface ImageDeps extends Omit<ReleaseInstallDeps, "onImage" | "platform" | "arch"> {
  dataDir: string;
  /** What this image offers a release (`IMAGE_LEVEL`). */
  level: number;
  /** The version asking: the running server's, or the image's. */
  version?: string;
  now?: () => Date;
  freeAt?: (folder: string) => number;
}

/**
 * The release the image takes, whatever computer it is on: all of them have the same bundle, and differ in the Node it leaves
 * out. With one name, a volume that moves to a computer of another kind keeps its release and the way back.
 */
const RELEASE_FOR = { platform: "linux", arch: "x64" };

/** The releases on the volume. Pointing at one that isn't there is pointing at the image's own server, which has no folder. */
function imageInstall({ dataDir, level, ...deps }: ImageDeps): ReleaseInstall {
  const root = imageInstallRoot(dataDir);
  // Never null: there is a release for that platform.
  const install = releasesIn(root, { ...deps, ...RELEASE_FOR, onImage: { level } })!;
  const releases = join(root, "releases");
  return {
    ...install,
    pointAt(release) {
      if (!existsSync(join(releases, release))) return removeDurably(join(root, "current"));
      if (currentRelease(root) === release) return;
      try {
        install.pointAt(release);
      } catch (error) {
        // On a full disk it can still be removed, and without it an update only goes back (`settle`).
        removeDurably(join(root, "current"));
        throw error;
      }
    },
    keepOnly(kept) {
      if (existsSync(releases)) install.keepOnly(kept);
    },
  };
}

/** The release `current` points at; null when it is the image's turn. */
function currentRelease(root: string): string | null {
  try {
    return basename(readlinkSync(join(root, "current")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const imageSteps = (deps: ImageDeps): UpdateSteps =>
  createUpdateSteps({
    ...deps,
    install: imageInstall(deps),
    // Without a runner inside this Cortex: that opens its data only once the trial has ended well (server.ts).
    homes: () => ({ cortex: deps.dataDir, runner: null }),
    releaseBytes: RELEASE_BYTES,
  });

/** The running server's side. */
export interface ImageUpdate extends OwnUpdate {
  /** Writes down that the entry point is to copy the data and start `version`. Cortex ends next. */
  ask: (version: string, boards: readonly BoardSummary[]) => void;
  /** Whether this server is the new version, on trial. */
  onTrial: () => boolean;
  /** Has the entry point let go of the port, in a moment. One from before it answered there has nothing to let go of. */
  askForPort: () => void;
}

export function createImageUpdate(deps: ImageDeps): ImageUpdate {
  // The room is asked of it, also before the first download.
  mkdirSync(imageInstallRoot(deps.dataDir), { recursive: true });
  const steps = imageSteps(deps);
  const running = steps.own.install.nameOf(deps.version ?? BRAND.version);
  return {
    ...steps.own,
    askForPort: () => steps.files.askForPort(),
    ask: (version, boards) => steps.begin("asked", version, boards),
    onTrial() {
      try {
        const mark = steps.files.mark();
        return mark?.stage === "trying" && mark.toRelease === running;
      } catch {
        // The entry point has cleared one it couldn't read, so this one was written since: by nobody.
        return false;
      }
    },
  };
}

/** The server the entry point starts. */
export interface PickedServer {
  version: string;
  /** Its bundle on the volume; null for the image's own. */
  path: string | null;
}

/** The entry point's side. All of it is done as the server's user, with nothing running on the data. */
export interface ImageLauncher {
  /**
   * Goes on with an update that is under way: makes the copy and switches, or puts it back. `try`: the new version is to be
   * started on trial. Rejects when it couldn't be done yet, and the next start goes on.
   */
  settle: () => Promise<"none" | "try">;
  /** The newer of the image's server and the volume's. Throws, saying what to do, when neither can run. */
  choose: () => PickedServer;
  /** `choose`, to start it: removes what the image has overtaken, and refuses data the image is too old for. */
  pick: () => PickedServer;
  /**
   * Counts a start of the new version, before it. False when it couldn't, on a full disk say: as that would go on for ever, the
   * version before is back then, and `settle` says so.
   */
  countStart: () => boolean;
  /** Whether the new version hasn't decided yet that it works. No longer once it has, also when it asks for the next update. */
  onTrial: () => boolean;
  /** Why this start of the new version was ended. */
  didntStart: (why: string) => void;
  /** Whether the version started last wants the port the entry point answers on. */
  portWanted: () => boolean;
  /** Whether a server still has the data, such as one that was ended and takes its time. */
  dataInUse: () => boolean;
}

/** Whether an update of the image's is under way. Reads nothing, as the image's health check asks it as root. */
export const imageUpdateUnderWay = (dataDir: string): boolean =>
  existsSync(join(imageInstallRoot(dataDir), "update", "mark.json"));

export function createImageLauncher(deps: ImageDeps): ImageLauncher {
  const { dataDir, level } = deps;
  const log: Logger = deps.log ?? console;
  const version = deps.version ?? BRAND.version;
  const root = imageInstallRoot(dataDir);
  const steps = imageSteps(deps);
  const { files } = steps;
  const { install } = steps.own;
  const folderOf = (release: string) => join(root, "releases", release);
  const serverIn = (release: string) => join(folderOf(release), "lib", "server.mjs");
  /** The version in a release's name, which is there also when its folder is damaged. */
  const [before, after] = install.nameOf("\n").split("\n") as [string, string];
  const versionOf = (release: string): string =>
    release.startsWith(before) && release.endsWith(after) ? release.slice(before.length, -after.length) : release;

  /** Why the release can't be started here; null when it can. */
  function unusable(release: string): string | null {
    const wanted = versionOf(release);
    let has: string | null = null;
    try {
      has = readFileSync(join(folderOf(release), "VERSION"), "utf8").trim();
    } catch {
      // Gone, or cut short: what it says next.
    }
    if (has !== wanted || !existsSync(serverIn(release))) return `${wanted} isn't whole on the volume`;
    return runsOn(level, folderOf(release)) ? null : `${wanted} needs a newer image than this one (${version})`;
  }

  function choose(): PickedServer {
    const release = currentRelease(root);
    if (release === null || !isNewerVersion(versionOf(release), version)) return { version, path: null };
    const why = unusable(release);
    if (why === null) return { version: versionOf(release), path: serverIn(release) };
    throw new Error(
      `${why}, and ${versionOf(release)} is what ran last on this data, so nothing older was started. Set the image's ` +
        `tag to ${versionOf(release)} or newer`,
    );
  }

  /** Whether the image's own server is too old for the data. */
  function tooOldForData(): boolean {
    try {
      return dataIsNewer({ homeDir: dataDir, dbPath: join(dataDir, BOARD_DB_FILE) });
    } catch (error) {
      // A database that can't be read is for the server to say, as it opens the others.
      log.warn(`[update] couldn't tell which version used the data last: ${messageOf(error)}`);
      return false;
    }
  }

  /** The mark, with the data folder where it is now: the volume may be mounted elsewhere since. */
  function markHere(): UpdateMark | null {
    const mark = files.mark();
    if (!mark || (mark.homes.length === 1 && mark.homes[0] === dataDir)) return mark;
    const here = { ...mark, homes: [dataDir] };
    try {
      files.setMark(here);
    } catch (error) {
      log.warn(`[update] couldn't write down where the data is now: ${messageOf(error)}`);
    }
    return here;
  }

  /** Does what a try needs on the disk. When it can't, the version before comes back, which needs no room; false then. */
  function orComeBack(mark: UpdateMark, write: () => void): boolean {
    try {
      write();
      return true;
    } catch (error) {
      steps.comeBack({ ...mark, why: mark.why ?? `its start couldn't be written down: ${messageOf(error)}` });
      return false;
    }
  }

  return {
    choose,

    async settle() {
      let mark: UpdateMark | null;
      try {
        mark = markHere();
      } catch (error) {
        // Written in one step, so something else wrote it. An old version still refuses data a newer one has changed.
        log.warn(`[update] can't tell how far an update was, so it is left as it is: ${messageOf(error)}`);
        files.clear();
        return "none";
      }
      if (!mark) {
        if (files.onTrial()) files.clear();
        return "none";
      }
      if (mark.stage === "back") {
        steps.comeBack(mark);
        return "none";
      }
      if (mark.stage === "copying") {
        const why = "it was cut short while the data was being copied, before anything had changed";
        steps.failed(mark, { why, cameBack: false });
        dropCopy(mark.homes);
        return "none";
      }
      if (!isNewerVersion(mark.to, version)) {
        log.warn(`[update] the image is ${version} now, so the update from ${mark.from} to ${mark.to} is over`);
        files.clear();
        return "none";
      }
      const why = unusable(mark.toRelease);
      if (mark.stage === "asked") {
        if (why !== null) {
          steps.abandon(why);
          return "none";
        }
        try {
          files.setMark({ ...mark, stage: "copying" });
          await steps.copyAndSwitch();
        } catch (error) {
          steps.abandon(messageOf(error));
          return "none";
        }
        return "try";
      }
      if (takenUp(dataDir)) {
        steps.leave(mark);
        return "none";
      }
      // One that doesn't point at the new version was cut short before the switch, or on a way back that a full disk kept from
      // being written down. Some of the data may be back then, which the new version may not have again.
      if (why !== null || files.starts() >= TRIAL_STARTS || currentRelease(root) !== mark.toRelease) {
        steps.comeBack(why === null ? mark : { ...mark, why });
        return "none";
      }
      // Cut short as it ended well: it shows once more that it works.
      const counts = files.onTrial() || orComeBack(mark, () => files.beginTrial(mark));
      return counts ? "try" : "none";
    },

    pick() {
      const picked = choose();
      if (picked.path !== null) return picked;
      if (tooOldForData()) {
        throw new Error(
          `the data in ${dataDir} was last used by a newer version, which ${version} could damage, so it wasn't started. ` +
            "Set the image's tag to that version or a newer one",
        );
      }
      const overtaken = currentRelease(root);
      if (overtaken !== null) {
        logInfo(log, "update", `the image's ${version} takes over from ${versionOf(overtaken)} on the volume`);
        // Before the releases, so that it never points at one that is gone.
        removeDurably(join(root, "current"));
      }
      // One that is newer may be here already for an update that was cancelled.
      if (existsSync(join(root, "releases"))) {
        install.keepOnly(readdirSync(join(root, "releases")).filter((r) => isNewerVersion(versionOf(r), version)));
      }
      return picked;
    },

    countStart() {
      const mark = markHere();
      if (!mark) throw new Error("No update is under way");
      return orComeBack(mark, () => files.countStart());
    },
    onTrial: () => files.onTrial(),
    didntStart: steps.own.didntStart,
    portWanted: () => files.portWanted(),
    dataInUse: () => dataFolderInUse(dataDir),
  };
}
