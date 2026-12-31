import {
  AGENT_HARNESSES,
  customAutomationId,
  liveAgentLinks,
  SAIL_ACTIVE_STATUSES,
  type SessionLink,
  type ThreadLink,
} from "@repo/contracts";
import type { Services } from "../services/types.ts";

/** An agent that keeps a new one off its task. */
export interface LiveAgent {
  /** Which one, and what is known of it: "its Codex session on bridge is still working". */
  reason: string;
  /** Known to be at work, or to wait on somebody. False when the board only can't tell that it is done. */
  working: boolean;
  /** Its link; null for a run of Sail's. */
  linkId: string | null;
  /** The machine it is on, by its install's id; null for one the board has no machine for. */
  machine?: { id: string; name: string } | null;
  /** What says that it is done, for one the board can't tell of. */
  settle: string | null;
}

/** `liveAgentOf`, as one sentence for a run's summary and an agent. */
export function liveAgent(services: Services, taskId: string, except?: string): string | null {
  const live = liveAgentOf(services, taskId, except);
  return live && (live.settle ? `${live.reason} (${live.settle})` : live.reason);
}

/**
 * Why no new agent may start on the task now, or null when one may: the board's one answer to "does this task have a
 * live agent?" (docs/features/sail.md (Start planned tasks)). Any run of it still queued or running whose automation may
 * start an agent (`except`, the run asking, aside), or any thread or session linked to it whose latest word isn't that
 * it is done (`liveAgentLinks`).
 * Asked where an agent is about to launch: by Start planned's check and action on Cortex, and by the machine right
 * before its launch, after every wait (`startRefusalOf`).
 */
export function liveAgentOf(services: Services, taskId: string, except?: string): LiveAgent | null {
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
    return {
      reason: "another of Sail's runs with an agent on it is still going",
      working: true,
      linkId: null,
      settle: null,
    };
  }
  const handoffs = runs
    .filter((r) => !SAIL_ACTIVE_STATUSES.includes(r.status))
    .map((r) => ({ threadUrl: r.threadUrl, sessionId: r.sessionId, endedAt: r.finishedAt ?? r.updatedAt }));
  const task = services.tasks.summary(taskId);
  const silent = leftUnanswered(services, task);
  if (silent) return silent;
  const live = liveAgentLinks(task, handoffs).map((l) => {
    const machine = l.ref.machine ?? null;
    // Nothing reads it on a machine that was removed or replaced, so settling or closing it there changes nothing here.
    const gone = machine !== null && services.fleet.byInstance(machine.id) === null;
    return { ...wordsFor(l), machine, ...(gone ? { settle: "unlink it if it is done" } : {}) };
  });
  // One that is known to work says more than one the board can't tell of.
  return live.find((l) => l.working) ?? live[0] ?? null;
}

const threadName = (link: ThreadLink): string =>
  `its T3 Code thread ${link.snapshot?.title ? `"${link.snapshot.title}"` : link.ref.threadId}`;

const SETTLE_THREAD = "settle, archive or unlink it if it is done";

/** What is known of an agent that isn't done (`liveAgentLinks`), in plain words. */
function wordsFor(link: ThreadLink | SessionLink): LiveAgent {
  const on = link.ref.machine ? ` on ${link.ref.machine.name}` : "";
  const status = link.snapshot?.status;
  const say = (what: string, working: boolean): LiveAgent =>
    link.kind === "t3_thread"
      ? { reason: `${threadName(link)}${on} ${what}`, working, linkId: link.id, settle: SETTLE_THREAD }
      : {
          reason: `its ${AGENT_HARNESSES[link.ref.harness].label} session${on} ${what}`,
          working,
          linkId: link.id,
          settle: "close it, or unlink it if it is done",
        };
  if (status === "working" || status === "busy") return say("is still working", true);
  if (status === "waiting") return say("is still waiting on its own work", true);
  if (status === "input") return say("is waiting for an answer", true);
  if (status === "approval") return say("is waiting for an approval", true);
  if (status === "running") {
    return say("is still open and may still be at work: the board can only see that it is open", false);
  }
  if (!status || status === "unknown") return say("may still be at work: the board can't see what it is doing", false);
  // Quiet when it was last read, and unreadable since (`readFailed`, `forgetMachineSessions`).
  if (link.syncedAt === null) return say("may still be at work: the board can't read what it is doing now", false);
  // Idle, or done, by a word that is no news of what it was last asked to do.
  return say("may still be at work: the board hasn't heard from it since it last got something to do", false);
}

/**
 * A thread in the T3 Code of a machine the task was moved or taken from that hasn't answered since (`stillToTell`):
 * Cortex marked it idle as the task left (`forgetMachineSessions`), but only that machine can stop it, so it may still
 * be at work until its report comes. Settling, archiving or unlinking it lets a new agent start before then.
 */
function leftUnanswered(services: Services, task: ReturnType<Services["tasks"]["summary"]>): LiveAgent | null {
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
    return {
      reason: `${threadName(link)} on ${name} may still be at work: ${name} hasn't answered since the task left it`,
      working: false,
      linkId: link.id,
      settle: SETTLE_THREAD,
    };
  }
  return null;
}
