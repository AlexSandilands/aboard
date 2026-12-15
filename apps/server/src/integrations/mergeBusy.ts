import { AGENT_HARNESSES, SAIL_ACTIVE_STATUSES, busyLinks, linkMachineOf, taskLabel } from "@repo/contracts";
import type { Services } from "../services/types.ts";

/** How many of a task's runs are looked at for one still going: far more than one task ever has at once. */
const RUNS_LOOKED_AT = 200;

type AgentLink = ReturnType<typeof busyLinks>[number];

const linkId = (link: AgentLink): string => (link.kind === "agent_session" ? link.ref.sessionId : link.ref.threadId);

// What kind of agent it is, never its id: the refusal mustn't hand another agent an id to pass as `self`.
const agentKind = (link: AgentLink): string =>
  link.kind === "agent_session" ? `a ${AGENT_HARNESSES[link.ref.harness].label} session` : "a T3 thread";

/**
 * What is at work on a task whose PR the server is about to merge (ADR 0034), said as a sentence; null when nothing is.
 * The Merge button warns with it and merges anyway once the user confirms; merge_task_pr refuses with it. Counts a
 * hand-over going, a Sail run queued or running (the board's own or a machine's, as its log reported it), a machine the
 * task was taken back from by force that hasn't let go of it yet, and an agent session or thread that is working where
 * the task's code is now.
 *
 * `self` is every id merge_task_pr's caller linked itself by (its session id and, in T3 Code, its thread id too): the
 * task's own agent is mid-turn while it asks, so it isn't counted, or it could never merge. It is the caller's word, as
 * `actor` is, and only ever narrows a refusal; the head check still guards the merge itself. `forAgent` says what kind
 * of agent is at work and how to pass `self`.
 */
export function mergeBusy(
  services: Pick<Services, "tasks" | "sail" | "holds" | "fleet">,
  taskId: string,
  handingOver: (taskId: string) => boolean,
  options: { self?: readonly string[] | undefined; forAgent?: boolean } = {},
): string | null {
  const task = services.tasks.summary(taskId);
  const label = taskLabel(task);
  if (handingOver(taskId)) return `${label} is being handed over to a machine`;
  const run = services.sail
    .runsForTask(taskId, RUNS_LOOKED_AT)
    .find((r) => !r.dryRun && SAIL_ACTIVE_STATUSES.includes(r.status));
  if (run) {
    const where = run.machine ? ` on ${run.machine.name}` : "";
    return `A Sail run is ${run.status} for ${label}${where}`;
  }
  // Taken back by force: the board can't see that machine's agents, and the one there may still be working (ADR 0034).
  const lost = services.holds.lettingGo(taskId);
  if (lost.length > 0) {
    const names = lost.map((m) => m.machineName).join(" and ");
    return `${label} was taken back from ${names}, which hasn't let go of it yet: an agent there may still be at work on it`;
  }
  const hold = services.holds.get(taskId);
  const machine = hold ? services.fleet.list().find((m) => m.id === hold.machineId) : undefined;
  // Only where the code is now: a session left on a machine the task moved from (#234) isn't refreshed, so its last
  // "busy" could stand for ever.
  const codeAt = hold ? (machine?.instanceId ?? hold.machineId) : null;
  const self = new Set((options.self ?? []).map((id) => id.trim().toLowerCase()));
  const agent = busyLinks(task).findLast((l) => linkMachineOf(l) === codeAt && !self.has(linkId(l).toLowerCase()));
  if (!agent) return null;
  const where = machine ? ` on ${machine.name}` : "";
  if (!options.forAgent) return `An agent is at work on ${label}${where}`;
  if (self.size > 0) return `An agent is at work on ${label}${where} (${agentKind(agent)} that isn't one of your ids)`;
  return (
    `An agent is at work on ${label}${where} (${agentKind(agent)}; if that is you, call again with self set to ` +
    `every id you linked yourself by: your session id and, in T3 Code, your thread id)`
  );
}
