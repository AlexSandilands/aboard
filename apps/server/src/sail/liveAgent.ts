import { customAutomationId, liveAgentLinks, SAIL_ACTIVE_STATUSES } from "@repo/contracts";
import type { Services } from "../services/types.ts";

/**
 * Why no new agent may start on the task now, or null when one may: the board's one answer to "does this task have a
 * live agent?" (docs/features/sail.md (Start planned tasks)). Any run of it still queued or running whose automation may
 * start an agent (`except`, the run asking, aside), or any thread or session linked to it whose latest word isn't that
 * it is done (`liveAgentLinks`).
 * Asked where an agent is about to launch: by Start planned's check and action on Cortex, and by the machine right
 * before its launch, after every wait (`startRefusalOf`).
 */
export function liveAgent(services: Services, taskId: string, except?: string): string | null {
  const runs = services.sail.agentRunsForTask(taskId).filter((r) => r.id !== except);
  // Any run may have an agent on it before it links one (a CLI that names its session only once it answers), unless it
  // started as one that starts none: by what was recorded with it, since its automation may have changed since. One
  // from before that was recorded counts, unless its automation is a built-in one that starts none, which never changes.
  const builtInsStartingNone = new Set(
    services.sail
      .automations()
      .filter((a) => !a.needsAgent && customAutomationId(a.key) === null)
      .map((a) => a.key),
  );
  const startsAgent = (r: (typeof runs)[number]) => r.startsAgent ?? !builtInsStartingNone.has(r.automation);
  if (runs.some((r) => SAIL_ACTIVE_STATUSES.includes(r.status) && startsAgent(r))) {
    return "another of Sail's runs with an agent on it is still going";
  }
  const handoffs = runs.flatMap((r) =>
    r.threadUrl && !SAIL_ACTIVE_STATUSES.includes(r.status)
      ? [{ threadUrl: r.threadUrl, endedAt: r.finishedAt ?? r.updatedAt }]
      : [],
  );
  const task = services.tasks.summary(taskId);
  const silent = leftUnanswered(services, task);
  if (silent) return silent;
  const live = liveAgentLinks(task, handoffs)[0];
  if (!live) return null;
  const what =
    live.kind === "t3_thread"
      ? `its T3 Code thread ${live.snapshot?.title ? `"${live.snapshot.title}"` : live.ref.threadId}`
      : `its ${live.ref.harness} session`;
  return `${what} may still be at work (settle, archive or unlink it if it is done)`;
}

/**
 * A thread in the T3 Code of a machine the task was moved or taken from that hasn't answered since (`stillToTell`):
 * Cortex marked it idle as the task left (`forgetMachineSessions`), but only that machine can stop it, so it may still
 * be at work until its report comes. Settling, archiving or unlinking it lets a new agent start before then.
 */
function leftUnanswered(services: Services, task: ReturnType<Services["tasks"]["summary"]>): string | null {
  const owing = services.holds.stillToTell(task.id);
  if (owing.length === 0) return null;
  const names = new Map<string, string>();
  for (const machineId of owing) {
    try {
      const machine = services.fleet.get(machineId);
      names.set(machine.instanceId, machine.name);
    } catch {
      // Removed since: what it still runs is out of the board's reach either way.
    }
  }
  for (const link of task.links) {
    if (link.kind !== "t3_thread" || !link.ref.machine || link.snapshot?.archived || link.snapshot?.settled) continue;
    const name = names.get(link.ref.machine.id);
    if (!name) continue;
    const what = link.snapshot?.title ? `"${link.snapshot.title}"` : link.ref.threadId;
    return `its T3 Code thread ${what} on ${name} may still be at work: ${name} hasn't answered since the task left it (settle, archive or unlink the thread if it is done)`;
  }
  return null;
}
