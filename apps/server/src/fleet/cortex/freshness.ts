// Whether what Cortex has of a machine's held tasks can be judged yet (docs/features/fleet.md#after-a-wake).
// After Cortex boots or wakes from suspend, what it has of a held task is what the machine last logged before
// then: the agent there may have carried on all night. Anything that judges a held task from that (a quiet-task
// reminder, Orchestrate's look over a project) waits until the machine's log has been read through since, or the
// machine has stayed out of reach for OFFLINE_AFTER_MS, in which case the last-known state is all there is and it is
// judged on that.

/**
 * How long every round since the wake must have failed before the machine counts as offline. Right after a resume
 * the network is usually still coming back and the machine's connection has to be opened again (it retries at 2s,
 * 4s, 8s, …), so the first rounds fail for a machine that answers moments later with its night's work.
 */
export const OFFLINE_AFTER_MS = 2 * 60_000;

/** How a round with a machine ended: its log read through, more still to read, or the machine not reached. */
export type RoundOutcome = "caught_up" | "behind" | "unreachable";

export interface HeldFreshness {
  /** The board woke (a gap in the engine's ticks): what it has of every machine is stale until each is read again. */
  woke(at: Date): void;
  /** A round with the machine that began at `startedAt` ended so. */
  round(machineId: string, startedAt: Date, outcome: RoundOutcome): void;
  /**
   * Whether the machine's held tasks can be judged: the latest round with it that began since the wake read its log
   * through, or every round has failed for OFFLINE_AFTER_MS since the wake (or since the last one that reached it).
   */
  settled(machineId: string): boolean;
}

/** `onSettled` is told when a round makes a machine's held tasks ones to judge, so what waited for that needn't look. */
export function createHeldFreshness(
  now: () => Date = () => new Date(),
  onSettled: () => void = () => {},
): HeldFreshness {
  // Booting counts as waking: the board has slept for as long as it was off.
  let wokeAt = now().getTime();
  /** Per machine, the round that began last, and when the run of failed rounds it ends began. */
  const latest = new Map<string, { startedAt: number; outcome: RoundOutcome; failingSince: number | null }>();
  const settled = (machineId: string): boolean => {
    const last = latest.get(machineId);
    // A round that began before the wake may have read the log before the machine's night's work.
    if (!last || last.startedAt < wokeAt || last.outcome === "behind") return false;
    if (last.outcome === "caught_up") return true;
    // Failures from before the wake say nothing about now: the wait starts again at the wake.
    return now().getTime() - Math.max(last.failingSince ?? last.startedAt, wokeAt) >= OFFLINE_AFTER_MS;
  };
  /** The machines `onSettled` was told of since they last had to wait. */
  const told = new Set<string>();
  return {
    woke(at) {
      wokeAt = Math.max(wokeAt, at.getTime());
      told.clear();
    },
    round(machineId, startedAt, outcome) {
      const at = startedAt.getTime();
      // Rounds can overlap (a release reads the log beside the loop): the one that began last says the most.
      const previous = latest.get(machineId);
      if ((previous?.startedAt ?? -Infinity) > at) return;
      const failingSince = outcome !== "unreachable" ? null : (previous?.failingSince ?? at);
      latest.set(machineId, { startedAt: at, outcome, failingSince });
      if (!settled(machineId)) told.delete(machineId);
      else if (!told.has(machineId)) {
        told.add(machineId);
        onSettled();
      }
    },
    settled,
  };
}

/** For a server that holds no other machine's tasks (a runner, a test without machines): everything is current. */
export const ALWAYS_SETTLED: HeldFreshness = {
  woke: () => {},
  round: () => {},
  settled: () => true,
};
