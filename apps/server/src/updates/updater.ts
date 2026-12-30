import {
  BRAND,
  taskLabel,
  type CortexBusy,
  type CortexUpdateOutcome,
  type CortexUpdateProgress,
} from "@repo/contracts";
import type { AppContext } from "../app.ts";
import { AppError } from "../errors.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import type { CortexUpdateHere } from "../server.ts";
import type { DiskRoom } from "./copy.ts";
import { NeedsNewImageError } from "./imageLevel.ts";

// Cortex updating itself (ADR 0057), as far as Cortex does it: the download, holding back new work on this computer and
// waiting for what runs there. The service does the rest once Cortex has stopped (service.ts), or the image (image.ts). All of it is in memory, so a
// restart of Cortex meanwhile ends the update with nothing held and nothing changed.

/** How often a waiting update looks whether the work has ended. */
const POLL_MS = 2_000;

export interface CortexUpdater {
  /** Whether this Cortex can update itself at all. */
  available: boolean;
  /** What Cortex is in the middle of that a restart would cut off; null when nothing is. */
  busy(): CortexBusy | null;
  /** How much runs on this computer or in Cortex itself, which a restart would cut off too. */
  work(): number;
  progress(): CortexUpdateProgress | null;
  /** Whether it is about to restart Cortex, and what Cortex does by itself has to wait for that. */
  holds(): boolean;
  /** How the last one ended; null for one that says nothing of the running version any more. */
  outcome(): CortexUpdateOutcome | null;
  /** Starts updating to `version`, which the caller knows is out. Throws CONFLICT, saying why, when it can't. */
  begin(version: string): void;
  /** Ends one that has not stopped Cortex yet, and lets work start again. Throws CONFLICT when it is too late. */
  cancel(): void;
  /** Tells the owner of an update that failed while Cortex was away. */
  start(): void;
  stop(): void;
}

const GB = 1024 ** 3;
/** "1.4 GB", or MB below one; what is needed rounded up and what is free down, so the two never read the same. */
const size = (bytes: number, round: (n: number) => number): string =>
  bytes >= GB ? `${(round((bytes / GB) * 10) / 10).toFixed(1)} GB` : `${round(bytes / 1024 ** 2)} MB`;

export const noRoomText = (short: readonly DiskRoom[]): string =>
  `There isn't enough disk space. ${short
    .map(
      ({ folder, needed, free }) =>
        `The update needs ${size(needed, Math.ceil)} free where ${folder} is, and ${size(free, Math.floor)} is`,
    )
    .join(". ")}`;

/** What runs on this computer's machine, or on Cortex itself, for one board: a line for each. */
export function workOn(
  { services }: Pick<AppContext, "services">,
  machineId: string | null,
  /** With several boards, the board's name goes with each. */
  board: string | null,
): string[] {
  const on = board === null ? "" : ` (${board})`;
  const named = (taskId: string): string => {
    try {
      const task = services.tasks.summary(taskId);
      return `${taskLabel(task)} ${task.title}`;
    } catch {
      return "A task that was deleted";
    }
  };
  const runs = services.sail
    .runningHere(machineId)
    .map((run) => `${run.taskId ? named(run.taskId) : "Work without a task"}: Sail's ${run.automation}${on}`);
  const reviews = services.reviews
    .roundsWithStatus("running")
    .filter((round) => services.holds.get(round.taskId)?.machineId === machineId)
    .map((round) => `${named(round.taskId)}: a review${on}`);
  return [...runs, ...reviews];
}

export function createCortexUpdater(deps: {
  here: CortexUpdateHere | null;
  /** Holds back new work on this computer, or lets it go. */
  hold: (on: boolean) => void;
  /** What still runs on this computer, a line for each. */
  running: () => string[];
  /** What Cortex is in the middle of that a restart would cut off (the server is moving, say); null when nothing is. */
  refusal: () => CortexBusy | null;
  /** Notifies the owner of one that failed. False when it couldn't be, for the next start to try again. */
  tell: (outcome: CortexUpdateOutcome) => boolean;
  version?: string;
  now?: () => Date;
  pollMs?: number;
  log?: Logger;
}): CortexUpdater {
  const { here } = deps;
  const version = deps.version ?? BRAND.version;
  const log = deps.log ?? console;
  let going: { version: string; state: CortexUpdateProgress["state"]; abort: AbortController } | null = null;
  /** One that failed before Cortex stopped: only this process knows of it. */
  let failedHere: CortexUpdateOutcome | null = null;
  let timer: NodeJS.Timeout | null = null;

  const letGo = () => {
    if (timer) clearInterval(timer);
    timer = null;
    going = null;
    deps.hold(false);
  };

  const fail = (to: string, error: unknown) => {
    const why = messageOf(error);
    log.warn(`[update] ${version} → ${to} failed: ${why}`);
    letGo();
    const at = (deps.now?.() ?? new Date()).toISOString();
    const needsImage = error instanceof NeedsNewImageError;
    failedHere = {
      result: "failed",
      from: version,
      to,
      at,
      why,
      cameBack: false,
      ...(needsImage ? { needsImage } : {}),
    };
    const told = deps.tell(failedHere);
    if (!needsImage) return;
    try {
      // Still true after a restart, and only a download would tell again.
      here!.keep({ ...failedHere, told });
    } catch (failure) {
      log.warn(`[update] couldn't write down that ${to} needs a new image: ${messageOf(failure)}`);
    }
  };

  const requireRoom = (release: string | null) => {
    const short = here!.shortOfRoom(release);
    if (short.length > 0) throw new AppError("CONFLICT", noRoomText(short));
  };

  const update = async (to: string, abort: AbortController): Promise<void> => {
    try {
      await here!.install.fetch(to, abort.signal);
      if (abort.signal.aborted) return;
      going = { version: to, state: "waiting", abort };
      // Before the first look, so nothing starts between it and the stop.
      deps.hold(true);
      const waiting = deps.running();
      if (waiting.length > 0) {
        logInfo(log, "update", `${version} → ${to}: waiting for ${waiting.length} to end: ${waiting.join("; ")}`);
      }
      const look = () => {
        try {
          if (going?.state !== "waiting" || deps.running().length > 0) return;
          const refused = deps.refusal();
          if (refused) throw new AppError("CONFLICT", refused.why);
          requireRoom(null);
        } catch (error) {
          fail(to, error);
          return;
        }
        if (timer) clearInterval(timer);
        going = { version: to, state: "restarting", abort };
        here!.apply(to).catch((error: unknown) => fail(to, error));
      };
      timer = setInterval(look, deps.pollMs ?? POLL_MS);
      look();
    } catch (error) {
      if (!abort.signal.aborted) fail(to, error);
    }
  };

  return {
    available: here !== null,
    busy: () =>
      going ? { why: "Cortex is being updated. Try again once that is done.", passes: false } : deps.refusal(),
    work: () => deps.running().length,
    progress: () =>
      going && {
        state: going.state,
        version: going.version,
        waitingFor: going.state === "waiting" ? deps.running() : [],
      },
    holds: () => going !== null && going.state !== "downloading",
    outcome() {
      if (going) return null;
      if (failedHere) return failedHere;
      const kept = here?.outcome();
      if (!kept || (kept.result === "done" ? kept.to : kept.from) !== version) return null;
      const { told: _told, ...outcome } = kept;
      return outcome;
    },
    begin(to) {
      if (!here) {
        throw new AppError(
          "CONFLICT",
          "This Cortex can't update itself: only one the install script installed as a background service can, or the image " +
            "with a volume.",
        );
      }
      if (going?.version === to) return;
      if (going) throw new AppError("CONFLICT", `The update to ${going.version} is under way. Cancel it first.`);
      const refused = deps.refusal();
      if (refused) throw new AppError("CONFLICT", refused.why);
      requireRoom(here.install.nameOf(to));
      failedHere = null;
      const abort = new AbortController();
      going = { version: to, state: "downloading", abort };
      logInfo(log, "update", `${version} → ${to}: starting`);
      void update(to, abort);
    },
    cancel() {
      if (!going) return;
      if (going.state === "restarting") {
        throw new AppError("CONFLICT", "It is too late to cancel: the update has started to restart the server.");
      }
      logInfo(log, "update", `${version} → ${going.version}: cancelled`);
      going.abort.abort();
      letGo();
    },
    start() {
      const kept = here?.outcome();
      // One that another version than the old one follows, a newer image say, isn't news any more.
      if (!kept || kept.told || kept.result !== "failed" || kept.from !== version) return;
      const { told: _told, ...outcome } = kept;
      if (!deps.tell(outcome)) return;
      try {
        here!.told();
      } catch (error) {
        // Told again at the next start, which adds no second notification. Nothing Cortex should stay down for.
        log.warn(`[update] couldn't write down that the owner was told: ${messageOf(error)}`);
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      if (going?.state !== "restarting") going?.abort.abort();
    },
  };
}
