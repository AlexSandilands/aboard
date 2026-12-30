import { existsSync } from "node:fs";
import { join } from "node:path";
import { BRAND, type CortexUpdateOutcome } from "@repo/contracts";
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
  type DataHomes,
  type DiskRoom,
} from "./copy.ts";
import { updateFiles, type KeptOutcome, type UpdateFiles, type UpdateMark } from "./mark.ts";

// What an update of Cortex does whatever starts Cortex (ADR 0057): the copy, the switch to the new release, the trial's end and
// the way back. When each happens is the background service's to say (service.ts), or the image's (image.ts, ADR 0060).

/** What Cortex asks of an update of itself, and says of it: the same for the service and the image. */
export interface OwnUpdate {
  install: ReleaseInstall;
  /** The disks without the room for it. `release`: whether the download still has to fit too. */
  shortOfRoom: (release: string | null) => DiskRoom[];
  outcome: () => KeptOutcome | null;
  /** The owner was notified of the outcome. */
  told: () => void;
  /** Keeps how one ended that never got as far as stopping Cortex, for its next starts to know too. */
  keep: (outcome: KeptOutcome) => void;
  /** Throws, naming it, when a board that opened before the update doesn't now. */
  checkBoards: (boards: readonly BoardSummary[]) => void;
  /**
   * The new version works: the update is over, and the copy stays until the next one. Throws while the way back couldn't be
   * put out of use on the disk: a later start would still take it, so Cortex may take no change until this returns.
   */
  succeeded: () => void;
  /** The new version didn't start this time. Kept if it can be, so that it is known should the process end before the way back. */
  didntStart: (why: string) => void;
}

export interface UpdateStepsDeps {
  install: ReleaseInstall;
  homes: () => DataHomes;
  /** What a release takes on the disk: its download and what it unpacks to, both there for a moment. */
  releaseBytes: number;
  version?: string;
  now?: () => Date;
  freeAt?: (folder: string) => number;
  log?: Logger;
}

export interface UpdateSteps {
  /** What `OwnUpdate` asks. */
  own: OwnUpdate;
  files: UpdateFiles;
  /** Writes down that the update has begun. */
  begin: (stage: "asked" | "copying", version: string, boards: readonly BoardSummary[]) => void;
  /** Copies the data and points at the new release. Throws when another server has one of the data folders. */
  copyAndSwitch: () => Promise<void>;
  /** The copy or the switch didn't work: the old version goes on, on data nothing has changed. */
  abandon: (why: string) => void;
  /** It ended without the new version. */
  failed: (mark: UpdateMark, over: Pick<CortexUpdateOutcome, "cameBack" | "dataLeft"> & { why: string }) => void;
  /** Puts the copy back and points at the old release. Throws when it was cut short: done again, it goes on. */
  comeBack: (mark: UpdateMark) => void;
  /** The update is over, and nothing of it is put back: Cortex's data is what another server made of it. */
  leave: (mark: UpdateMark) => void;
  sayBack: (mark: UpdateMark, why: string) => void;
}

export function createUpdateSteps(deps: UpdateStepsDeps): UpdateSteps {
  const { install } = deps;
  const log = deps.log ?? console;
  const version = deps.version ?? BRAND.version;
  const files = updateFiles(install.root);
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
    files,
    own: {
      install,

      shortOfRoom(release) {
        const here = release !== null && existsSync(join(install.root, "releases", release));
        const also = release === null || here ? [] : [{ folder: install.root, bytes: deps.releaseBytes }];
        return shortOfRoom(databasesOf(deps.homes()), also, deps.freeAt);
      },
      outcome: files.outcome,
      told() {
        const outcome = files.outcome();
        if (outcome && !outcome.told) files.setOutcome({ ...outcome, told: true });
      },

      keep: (outcome) => files.setOutcome(outcome),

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
        try {
          const mark = files.mark();
          if (mark) files.setMark({ ...mark, why });
        } catch (error) {
          log.warn(`[update] couldn't write down why it didn't start (${why}): ${messageOf(error)}`);
        }
      },
    },

    begin(stage, to, boards) {
      const { cortex, runner } = deps.homes();
      files.setMark({
        stage,
        from: version,
        to,
        fromRelease: install.nameOf(version),
        toRelease: install.nameOf(to),
        homes: runner === null ? [cortex] : [cortex, runner],
        boards: boards.filter((b) => b.error === null).map(({ id, name }) => ({ id, name })),
        why: null,
      });
    },

    async copyAndSwitch() {
      const mark = files.mark();
      if (!mark) throw new Error("No update is under way");
      const homes = deps.homes();
      const opened = new Set(mark.boards.map((b) => b.id));
      const unreadable = (boardsOnDisk(homes.cortex) ?? [])
        .filter((board) => !opened.has(board.id))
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

    failed,
    comeBack,
    leave,
    sayBack,
  };
}
