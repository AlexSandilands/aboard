// Whether the board's copy of a machine's held tasks can be judged yet (docs/features/remote-machines.md#after-a-wake).
// After the board boots or wakes from suspend, what it has of a held task is what the machine last logged before
// then: the agent there may have carried on all night. Anything that judges a held task from that copy (a quiet-task
// reminder, Orchestrate's look over a project) waits until the machine's log has been read through since, or the
// machine couldn't be reached, in which case the last-known state is all there is and it is judged on that.

/** How a round with a machine ended: its log read through, more still to read, or the machine not reached. */
export type RoundOutcome = "caught_up" | "behind" | "unreachable";

export interface HeldFreshness {
  /** The board woke (a gap in the engine's ticks): what it has of every machine is stale until each is read again. */
  woke(at: Date): void;
  /** A round with the machine that began at `startedAt` ended so. */
  round(machineId: string, startedAt: Date, outcome: RoundOutcome): void;
  /**
   * Whether the machine's held tasks can be judged: the latest round with it that began since the wake either read
   * its log through (`caughtUpAt`) or couldn't reach it.
   */
  settled(machineId: string): boolean;
}

export function createHeldFreshness(now: () => Date = () => new Date()): HeldFreshness {
  // Booting counts as waking: the board has slept for as long as it was off.
  let wokeAt = now().getTime();
  const latest = new Map<string, { startedAt: number; outcome: RoundOutcome }>();
  return {
    woke(at) {
      wokeAt = Math.max(wokeAt, at.getTime());
    },
    round(machineId, startedAt, outcome) {
      const at = startedAt.getTime();
      // Rounds can overlap (a release reads the log beside the loop): the one that began last says the most.
      if ((latest.get(machineId)?.startedAt ?? -Infinity) > at) return;
      latest.set(machineId, { startedAt: at, outcome });
    },
    settled(machineId) {
      const last = latest.get(machineId);
      // A round that began before the wake may have read the log before the machine's night's work.
      return !!last && last.startedAt >= wokeAt && last.outcome !== "behind";
    },
  };
}

/** For a server that holds no other machine's tasks (a runner, a test without machines): everything is current. */
export const ALWAYS_SETTLED: HeldFreshness = {
  woke: () => {},
  round: () => {},
  settled: () => true,
};
