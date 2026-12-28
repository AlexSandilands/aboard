import { existsSync } from "node:fs";
import { join } from "node:path";
import { BRAND, SERVER_LAUNCHER_NAME, type CortexUpdateOutcome } from "@repo/contracts";
import { boardDatabase, boardsOnDisk } from "../boards/onDisk.ts";
import type { BoardSummary } from "../boards/types.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import type { ReleaseInstall } from "../releaseInstall.ts";
import { DataFolderInUseError, takeDataFolder } from "../dataFolder.ts";
import {
  databasesOf,
  dropCopy,
  makeCopy,
  noteTakenUp,
  restoreCopy,
  shortOfRoom,
  takenUp,
  type DiskRoom,
} from "./copy.ts";
import { updateFiles, type KeptOutcome, type UpdateMark } from "./mark.ts";

// The part of an update of Cortex that happens while no Cortex runs (ADR 0057): the copy, the switch to the new release,
// and at the next start, whether it worked and the way back. The supervisor (osService/supervisor.ts) calls it, as it
// is what starts and stops Cortex.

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

export interface ServiceUpdate {
  install: ReleaseInstall;
  /** The disks without the room for it. `release`: whether the download still has to fit too. */
  shortOfRoom: (release: string | null) => DiskRoom[];
  outcome: () => KeptOutcome | null;
  /** The owner was notified of the outcome. */
  told: () => void;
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
  /** Throws, naming it, when a board that opened before the update doesn't now. */
  checkBoards(boards: readonly BoardSummary[]): void;
  /**
   * The new version works: the update is over, and the copy stays until the next one. Throws while the way back couldn't be
   * put out of use on the disk: a later start would still take it, so Cortex may take no change until this returns.
   */
  succeeded(): void;
  /** The new version didn't start this time. Kept, so that it is known should the process end before `goBack`. */
  didntStart(why: string): void;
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
  const files = updateFiles(install.root);
  const running = install.nameOf(version);
  let ending: UpdateMark | null = null;

  const record = (
    mark: Pick<UpdateMark, "from" | "to">,
    over: Pick<CortexUpdateOutcome, "result" | "why" | "cameBack" | "dataLeft">,
  ) => {
    const { from, to } = mark;
    try {
      files.setOutcome({
        from,
        to,
        at: (deps.now?.() ?? new Date()).toISOString(),
        told: over.result === "done",
        ...over,
      });
    } catch (error) {
      // The page can't say how it ended. The update itself doesn't depend on it.
      log.warn(`[update] couldn't write down how the update to ${to} ended: ${messageOf(error)}`);
    }
  };

  const failed = (mark: UpdateMark, over: Pick<CortexUpdateOutcome, "cameBack" | "dataLeft"> & { why: string }) => {
    log.warn(`[update] ${mark.from} → ${mark.to} failed: ${over.why}`);
    record(mark, { result: "failed", ...over });
    files.clear();
    // Downloaded afresh if it is tried again.
    install.keepOnly([mark.fromRelease]);
  };

  function comeBack(mark: UpdateMark): void {
    const starts = files.starts();
    const why =
      mark.why ??
      (starts === 0
        ? "it was cut short before the new version had started"
        : `${mark.to} ended ${starts === 1 ? "once" : `${starts} times`} while it was starting`);
    // Taken before anything is asked of them, so what is true of them stays true until the data is back.
    const taken: Array<() => void> = [];
    try {
      for (const home of mark.homes) {
        try {
          taken.push(takeDataFolder(home));
        } catch (error) {
          if (!(error instanceof DataFolderInUseError)) throw error;
          noteTakenUp(home);
        }
      }
      putBack(mark, why);
    } finally {
      // Also when the second couldn't be had: the next try would take the first for another server's.
      for (const letGo of taken) letGo();
    }
  }

  function putBack(mark: UpdateMark, why: string): void {
    const [cortex] = mark.homes;
    if (takenUp(cortex!)) {
      leave(mark);
      return;
    }
    // The runner's folder says nothing of the boards: one that another runner has used since keeps what that wrote.
    const homes = mark.homes.filter((home) => !takenUp(home));
    const others = mark.homes.filter((home) => takenUp(home));
    const kept = others.map(
      (home) => `. Another runner has used ${home} since, so that folder is as it left it, with the copy beside it`,
    );
    // Said first, so a start after a power cut here goes on with this and says the same.
    if (mark.stage !== "back") sayBack(mark, why);
    // `current` before the data, so a power cut from here on can't start the new version on data that is half put back. On a
    // disk too full even for that, once the data has made room.
    const pointed = pointBack(mark);
    const without = restoreCopy(homes);
    if (!pointed) install.pointAt(mark.fromRelease);
    if (without.length === 0) {
      logInfo(log, "update", "the data from before the update is back");
      failed(mark, { why: `${why}${kept.join("")}`, cameBack: true });
      dropCopy(homes);
      return;
    }
    // What is left of the copy is all there is of the data from before, so it stays for its owner.
    const gone = `There is no whole copy in ${without.join(" and ")}, so the data is as ${mark.to} left it`;
    failed(mark, { why: `${why}. ${gone}${kept.join("")}`, cameBack: true, dataLeft: true });
  }

  /** The update is over, and nothing of it is put back: Cortex's data is what another server made of it. */
  const leave = (mark: UpdateMark) => {
    log.warn(
      `[update] another server has used the data since, so nothing of it is put back any more. The copy from before ` +
        `the update stays in ${mark.homes.join(" and ")}`,
    );
    files.clear();
  };

  /** Whether `current` is the old release now. */
  const pointBack = (mark: UpdateMark): boolean => {
    try {
      install.pointAt(mark.fromRelease);
      return true;
    } catch (error) {
      log.warn(`[update] couldn't point at ${mark.from} yet: ${messageOf(error)}`);
      return false;
    }
  };

  /** Best effort, as the disk may be full: this release running while the new one is on trial says as much. */
  const sayBack = (mark: UpdateMark, why: string) => {
    try {
      files.setMark({ ...mark, stage: "back", why });
    } catch (error) {
      log.warn(`[update] couldn't write down that ${mark.to} goes back: ${messageOf(error)}`);
    }
  };

  return {
    install,

    shortOfRoom(release) {
      const here = release !== null && existsSync(join(install.root, "releases", release));
      const also = release === null || here ? [] : [{ folder: install.root, bytes: RELEASE_BYTES }];
      return shortOfRoom(databasesOf(deps.homes()), also, deps.freeAt);
    },
    outcome: files.outcome,
    told() {
      const outcome = files.outcome();
      if (outcome && !outcome.told) files.setOutcome({ ...outcome, told: true });
    },

    begin(to, boards) {
      const { cortex, runner } = deps.homes();
      files.setMark({
        stage: "copying",
        from: version,
        to,
        fromRelease: running,
        toRelease: install.nameOf(to),
        homes: [cortex, runner],
        boards: boards.filter((b) => b.error === null).map(({ id, name }) => ({ id, name })),
        why: null,
      });
    },

    async copyAndSwitch(boards) {
      const mark = files.mark();
      if (!mark) throw new Error("No update is under way");
      const homes = deps.homes();
      const broken = new Set(boards.filter((b) => b.error !== null).map((b) => b.id));
      const unreadable = (boardsOnDisk(homes.cortex) ?? [])
        .filter((board) => broken.has(board.id))
        .map((board) => boardDatabase(homes.cortex, board));
      const databases = databasesOf(homes);
      logInfo(log, "update", `copying ${databases.length} database(s) before the update to ${mark.to}`);
      const letGo: Array<() => void> = [];
      try {
        for (const home of mark.homes) letGo.push(takeDataFolder(home));
        await makeCopy(mark.homes, databases, new Set(unreadable));
        files.setMark({ ...mark, stage: "trying" });
        files.beginTrial(mark);
        install.pointAt(mark.toRelease);
      } finally {
        for (const release of letGo) release();
      }
      log.warn(`[update] ${mark.from} → ${mark.to}: the data is copied; restarting`);
    },

    abandon(why) {
      const mark = files.mark();
      if (!mark) return;
      install.pointAt(mark.fromRelease);
      failed(mark, { why, cameBack: false });
      dropCopy(mark.homes);
    },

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

    checkBoards(boards) {
      for (const { id, name } of files.mark()?.boards ?? []) {
        const board = boards.find((b) => b.id === id);
        if (!board) throw new Error(`the board "${name}" isn't there any more`);
        if (board.error !== null) throw new Error(`the board "${name}" doesn't open: ${board.error}`);
      }
    },

    succeeded() {
      // Kept from a try that removed the mark and then failed.
      const mark = files.mark() ?? ending;
      ending = mark;
      // The trial ends first: a start counted after it would bring back data the owner has gone on from.
      files.clear();
      ending = null;
      if (!mark) return;
      logInfo(log, "update", `${mark.from} → ${mark.to}: every board opened, so the update is done`);
      record(mark, { result: "done", why: null, cameBack: false });
      try {
        install.keepOnly([mark.fromRelease, mark.toRelease]);
      } catch (error) {
        log.warn(`[update] couldn't remove the releases before ${mark.from}: ${messageOf(error)}`);
      }
    },

    didntStart(why) {
      const mark = files.mark();
      if (mark) files.setMark({ ...mark, why });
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
