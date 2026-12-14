import { SAIL_START_PLANNED, taskLabel, unretiredKey } from "@repo/contracts";
import { notStartable } from "../../sail/automations/startPlanned.ts";
import { machineAgentHold } from "../../sail/limits.ts";
import type { ApplyResult } from "../../services/holds.ts";
import type { Services } from "../../services/types.ts";
import { messageOf, type Logger } from "../util.ts";
import { START_ACTOR } from "./startOn.ts";

// A start handed to a machine is that machine's Sail's to make (fleet.md#handing-over-at-start). The
// board ends its own run there, so nothing on the board would notice a machine that then never starts the task: this
// does, from what the machine's log says, and raises the task for the user.

/** How long a machine may take to start a task it holds, once the board has read its log up to now. */
export const STUCK_START_MS = 15 * 60_000;

export interface StuckStarts {
  /**
   * After each read of a machine's log: `result` is what it applied, null when the machine couldn't be read. A held
   * task the machine should start and hasn't, for STUCK_START_MS of reads that each caught up with its log, is
   * flagged, once per hold and entry into Planned.
   */
  read(machineId: string, result: ApplyResult | null): void;
}

export function createStuckStarts(deps: {
  services: () => Services;
  /** Whether the machine runs Sail itself: false for a runner from before it, null while unknown. */
  runsSail: (machineId: string) => boolean | null;
  /** The cortex role, which starts nothing itself: the way out is another machine. */
  inCloud?: boolean;
  now?: () => Date;
  log?: Logger;
}): StuckStarts {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? console;
  /** Per machine, since when the board has had all of its log: the machine's silence before then says nothing. */
  const caughtUpAt = new Map<string, number>();
  /**
   * Per machine, when each start it should make was first seen due here, by task, entry into Planned and hold. A task
   * becomes due on its own (its blocker finished, it was flagged or given a plan) long after it was handed over, so the
   * wait counts from then; a wait the user set up starts it again.
   */
  const dueSince = new Map<string, Map<string, number>>();
  /** The starts already flagged, by the same key. */
  const flagged = new Set<string>();

  const check = (s: Services, machineId: string, at: Date) => {
    // A runner from before Sail ran there gets its runs from the board, which flags them itself.
    if (deps.runsSail(machineId) === false) return;
    // Waits the user set up: Pause Sail (the machine takes the board's), and the machine's quiet hours and caps.
    if (s.sail.status().paused || machineAgentHold(s, machineId, at)) {
      dueSince.delete(machineId);
      return;
    }
    const automation = s.sail.automations().find((a) => a.key === SAIL_START_PLANNED);
    if (!automation) return;
    const machine = s.fleet.get(machineId);
    const before = dueSince.get(machineId) ?? new Map<string, number>();
    const due = new Map<string, number>();
    dueSince.set(machineId, due);
    for (const hold of s.holds.forMachine(machineId)) {
      const task = s.tasks.summary(hold.taskId);
      if (notStartable(task) !== null) continue;
      const resolved = s.sail.resolve(automation, task.projectId, task.parent?.id ?? null);
      if (!resolved.enabled || resolved.preview) continue;
      if (s.sail.isAutoPaused(SAIL_START_PLANNED, task.projectId)) continue;
      const key = `start:${task.id}:${task.statusChangedAt}`;
      const started = s.sail
        .runsForTask(task.id, 50)
        .some((r) => r.automation === SAIL_START_PLANNED && unretiredKey(r.dedupeKey) === key);
      if (started) continue;
      const seen = `${key}:${hold.heldAt}`;
      const since = before.get(seen) ?? at.getTime();
      due.set(seen, since);
      if (at.getTime() - Math.max(since, caughtUpAt.get(machineId)!) < STUCK_START_MS) continue;
      if (flagged.has(seen)) continue;
      flagged.add(seen);
      // One the user hasn't dealt with yet says enough.
      if (task.attentionRequest) continue;
      s.attention.request(
        task.id,
        `${machine.name} hasn't started ${taskLabel(task)} ${STUCK_START_MS / 60_000} minutes after taking it, ` +
          "though its Sail has room. Check Sail on that machine, or " +
          (deps.inCloud ? "move the task to another one." : "pull the task back to start it here."),
        START_ACTOR,
      );
    }
  };

  return {
    read(machineId, result) {
      if (!result || result.error || result.more) {
        caughtUpAt.delete(machineId);
        dueSince.delete(machineId);
        return;
      }
      const at = now();
      if (!caughtUpAt.has(machineId)) caughtUpAt.set(machineId, at.getTime());
      try {
        check(deps.services(), machineId, at);
      } catch (error) {
        log.warn(`[fleet] couldn't check the starts handed to a machine: ${messageOf(error)}`);
      }
    },
  };
}
