import { existsSync } from "node:fs";
import { join } from "node:path";
import { BRAND, SERVER_LAUNCHER_NAME } from "@repo/contracts";
import type { BoardSummary } from "../boards/types.ts";
import { messageOf, type Logger } from "../integrations/util.ts";
import type { ReleaseInstall } from "../releaseInstall.ts";
import { dropCopy, takenUp } from "./copy.ts";
import type { UpdateMark } from "./mark.ts";
import { createUpdateSteps, type OwnUpdate } from "./steps.ts";

// The part of a background service's update that happens while no Cortex runs (ADR 0057): the copy, the switch to the new
// release, and at the next start, whether it worked and the way back. What each of them does is in steps.ts. The
// supervisor (osService/supervisor.ts) calls it, as it is what starts and stops Cortex.

/** What a release takes: its download and what it unpacks to, both there for a moment. */
const RELEASE_BYTES = 400 * 1024 ** 2;

/** What a start of the service has to do about an update, before anything else. */
export type UpdateAtStart =
  /** Nothing, or nothing more: Cortex starts as ever. */
  | "none"
  /** This is the new version, on trial. */
  | "try"
  /** This is the new version, and it is the old one's turn: end, so the service starts that. */
  | "leave";

export interface ServiceUpdate extends OwnUpdate {
  /** Writes down that the data is about to be copied. Cortex still runs: throwing here stops nothing. */
  begin(version: string, boards: readonly BoardSummary[]): void;
  /**
   * Once Cortex has stopped: copies the data and points `current` at the new release. The process ends next. Throws when
   * another server has one of the data folders.
   */
  copyAndSwitch(boards: readonly BoardSummary[]): Promise<void>;
  /** The copy or the switch didn't work: the old version goes on, on data nothing has changed. */
  abandon(why: string): void;
  /** The data folders of the update that is under way, and whether this start is to put the copy back in them; else null. */
  underWay(): { cortex: string; runner: string; putsBack: boolean } | null;
  /** Puts the copy back when it is this version's turn to, and says what else this start has to do. */
  atStart(): UpdateAtStart;
  /** The new version doesn't work: the old release is next, and puts the copy back. */
  goBack(why: string): void;
  /**
   * Another server took up the data while the update was under way (the desktop app's): what it writes must not be lost to
   * the copy, which stays where it is. The update is over.
   */
  leaveToOther(): void;
}

export function createServiceUpdate(deps: {
  install: ReleaseInstall;
  homes: () => { cortex: string; runner: string };
  version?: string;
  now?: () => Date;
  freeAt?: (folder: string) => number;
  log?: Logger;
}): ServiceUpdate {
  const { install } = deps;
  const log = deps.log ?? console;
  const version = deps.version ?? BRAND.version;
  const running = install.nameOf(version);
  const steps = createUpdateSteps({ ...deps, version, log, releaseBytes: RELEASE_BYTES });
  const { files, failed, comeBack, leave, sayBack } = steps;

  return {
    ...steps.own,
    begin: (to, boards) => steps.begin("copying", to, boards),
    copyAndSwitch: () => steps.copyAndSwitch(),
    abandon: steps.abandon,

    underWay() {
      try {
        const mark = files.mark();
        if (!mark) return null;
        const [cortex, runner] = mark.homes as [string, string];
        return { cortex, runner, putsBack: running === mark.fromRelease && mark.stage !== "copying" };
      } catch {
        // `atStart` says so.
        return null;
      }
    },

    atStart() {
      let mark: UpdateMark | null;
      try {
        mark = files.mark();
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
      if (running === mark.fromRelease) {
        if (mark.stage === "copying") {
          const why = "it was cut short while the data was being copied, before anything had changed";
          failed(mark, { why, cameBack: false });
          dropCopy(mark.homes);
        } else comeBack(mark);
        return "none";
      }
      if (running === mark.toRelease && mark.stage === "trying") {
        if (!takenUp(mark.homes[0]!)) return "try";
        // Another server has gone on from it: a trial that failed would have nothing to go back to.
        leave(mark);
        return "none";
      }
      if (running === mark.toRelease && mark.stage === "back") {
        install.pointAt(mark.fromRelease);
        return "leave";
      }
      log.warn(
        `[update] ${version} was installed by hand while ${mark.from} was updating to ${mark.to}: that update is over, ` +
          `and its copy of the data stays in ${mark.homes.join(" and ")}`,
      );
      files.clear();
      return "none";
    },

    goBack(why) {
      const mark = files.mark();
      if (!mark) throw new Error("No update is under way");
      if (!existsSync(join(install.root, "releases", mark.fromRelease, "bin", SERVER_LAUNCHER_NAME))) {
        throw new Error(`${mark.from} isn't in ${install.root} any more, so nothing can go back to it`);
      }
      sayBack(mark, why);
      install.pointAt(mark.fromRelease);
      log.warn(`[update] ${mark.to} doesn't work: ${why}. Going back to ${mark.from}`);
    },

    leaveToOther() {
      const mark = files.mark();
      if (mark) leave(mark);
    },
  };
}
