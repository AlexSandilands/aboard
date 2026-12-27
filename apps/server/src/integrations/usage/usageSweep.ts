import type { UsageService } from "../../services/usage.ts";
import { track } from "../loopMonitor.ts";
import { messageOf } from "../util.ts";
import { createSharedTimers, createTurns, type SharedTimers, type Turns } from "../sharing.ts";

/**
 * Reads every linked session's tokens every 10 minutes, archived tasks included, on its own timer: the session
 * poller only runs while a browser is connected and only for live sessions. The first sweep runs shortly after
 * start, which backfills sessions linked before token tracking existed whose files are still there.
 */
export const USAGE_SWEEP_MS = 10 * 60_000;
const FIRST_SWEEP_MS = 30_000;

/**
 * `shared`: the machine's one timer and turn, on a runner with a store for each board: their sweeps go one after another,
 * so they never read a computer's transcripts at the same time.
 */
export function createUsageSweep(
  usage: () => Pick<UsageService, "sweep" | "stop">,
  log: Pick<Console, "warn">,
  shared: { timers: SharedTimers; turns: Turns } = { timers: createSharedTimers(), turns: createTurns() },
) {
  let leaveTimer: (() => void) | null = null;
  let stopped = false;
  let first: NodeJS.Timeout | null = null;
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      await shared.turns(async () => {
        // Its turn may come after its board left the machine, whose database is closed then.
        if (!stopped) await track("usage sweep", () => usage().sweep());
      });
    } catch (error) {
      log.warn(`[usage] sweep: ${messageOf(error)}`);
    } finally {
      running = false;
    }
  };
  return {
    start() {
      stopped = false;
      first = setTimeout(() => void sweep(), FIRST_SWEEP_MS).unref();
      leaveTimer ??= shared.timers.every("usage sweep", USAGE_SWEEP_MS, () => void sweep());
    },
    stop() {
      if (first) clearTimeout(first);
      first = null;
      leaveTimer?.();
      leaveTimer = null;
      stopped = true;
      usage().stop();
    },
  };
}
