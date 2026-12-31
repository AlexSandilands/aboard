import { canRetryRun, isUnapproved, SAIL_ACTIVE_STATUSES, SAIL_START_PLANNED, type NotStarting } from "@repo/contracts";
import { taskRunsOn } from "../../services/machines/runOn.ts";
import type { Services } from "../../services/types.ts";
import { machineRoomOf, notStartable, startKey, startPlannedOff } from "../capacity.ts";
import { liveAgentOf } from "../liveAgent.ts";

/**
 * Why Start planned isn't starting a Planned task the user flagged for it (docs/features/sail.md#why-a-task-isnt-starting):
 * the checks it makes itself, asked for one task, for the panel and get_task. Null when there is nothing to say: the
 * task isn't one it starts, waits for approval (which both say already), is being started, or goes on the next pass.
 * First what somebody has to change, then what passes by itself. It decides nothing about what starts.
 *
 * `notTaken` says why no machine can take the task now (`whyNotTaken`), its room aside; `isAway` whether the machine with
 * that install isn't connected.
 */
export function whyNotStarting(
  services: Services,
  taskId: string,
  now: Date,
  notTaken: (taskId: string) => string | null,
  isAway: (instanceId: string) => boolean,
): NotStarting | null {
  const { sail } = services;
  const task = services.tasks.summary(taskId);
  if (task.kind === "epic" || task.manual || task.archivedAt !== null) return null;
  if (task.status !== "planned" || task.sail !== true || isUnapproved(task)) return null;

  const key = startKey(task);
  const runs = sail.runsForTask(taskId, 200);
  const attempt = runs.find((r) => r.automation === SAIL_START_PLANNED && !r.dryRun && r.dedupeKey === key);
  if (attempt && SAIL_ACTIVE_STATUSES.includes(attempt.status)) return null;

  if (sail.status().paused) return { about: "sail", reason: "Sail is paused", setting: "pause_sail" };
  const off = startPlannedOff(services, task);
  if (off) return { about: "sail", reason: off, setting: "start_planned" };
  const reason = notStartable(task);
  if (reason) return { about: "task", reason };
  const project = services.projects.get(task.projectId);
  if (!project.repository && !project.onMachine) {
    return { about: "task", reason: "its project has no repository or folder for an agent to work in" };
  }
  if (attempt) {
    return {
      about: "attempt",
      reason: "Sail tried to start it already, and tries once each time it comes into Planned",
      ...(canRetryRun(attempt, runs) ? { runId: attempt.id } : {}),
    };
  }
  const live = liveAgentOf(services, taskId);
  if (live?.working && live.linkId && live.machine && isAway(live.machine.id)) {
    // Its last word is from before the machine went, and may stay so for days: only the user can tell.
    const said = `${live.reason}, as far as the board knows: ${live.machine.name} is offline`;
    return { about: "unsure", reason: said, linkId: live.linkId };
  }
  if (live) {
    return live.working || !live.linkId
      ? { about: "working", reason: live.reason }
      : { about: "unsure", reason: live.reason, linkId: live.linkId };
  }
  const waits = notTaken(taskId);
  if (waits) return { about: "machine", reason: waits };
  const where = taskRunsOn(services, taskId);
  const machineId = services.holds.get(taskId)?.machineId ?? where.machineId;
  // On Any machine with none picked yet, one with room was found just now.
  if (!machineId || machineRoomOf(services, machineId, now, new Set([taskId])).room > 0) return null;
  const { maxConcurrent } = sail.machineLimits(machineId).limits;
  return {
    about: "room",
    reason: `${services.fleet.get(machineId).name} has no room for another agent now (Agents at once is ${maxConcurrent} there)`,
  };
}
