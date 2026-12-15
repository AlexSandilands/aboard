import type { OthersOnMachine } from "../sail/limits.ts";
import { freeSlots, ownAgentHold, startOfDay } from "../sail/limits.ts";
import { agentsAtWork, wouldStart } from "../sail/automations/startPlanned.ts";
import type { Services } from "../services/types.ts";
import type { RunnerScope } from "./types.ts";

// The machine's limits hold for every board's store together (ADR 0038): each store's Sail counts what the others use.

/** What the runner's other stores use of the machine now: agents at work, and today's runs and spend. */
export function othersOnMachine(runner: Pick<RunnerScope, "boardId" | "stores">, at: Date): OthersOnMachine {
  const others: OthersOnMachine = { active: 0, started: 0, spendUsd: 0, waiting: 0 };
  for (const store of runner.stores()) {
    if (store.boardId === runner.boardId) continue;
    const { sail, tasks, workingCopies } = store.services;
    const agents = sail
      .automations()
      .filter((a) => a.needsAgent)
      .map((a) => a.key);
    const today = sail.usage(agents, startOfDay(at));
    others.active += agentsAtWork(store.services, at);
    others.started += today.started;
    others.spendUsd += today.spendUsd;
    // A board hands a machine only the tasks it is to start: one it holds still Planned waits for a slot. It takes a turn
    // only if its own Sail would start it now: a reference copy, or a board in its own quiet hours or past its own cap,
    // would hold the others to their share while slots stay empty.
    const wants =
      !sail.status().paused &&
      ownAgentHold(store.services, sail.engine(), at) === null &&
      tasks
        .summaries({ status: "planned" })
        .some((t) => workingCopies.role(t.id) === "held" && wouldStart(store.services, t));
    if (wants) others.waiting += 1;
  }
  return others;
}

/**
 * How many more tasks the machine can start now, sent with its heartbeat for the board's pick on Any machine (ADR 0039):
 * the most any of its boards' stores could, each by its own limits, quiet hours and caps, by this machine's clock, and
 * its turn of the machine's limit for all of them. A board takes no more than its own room on top (machineRoom). Null
 * with no store open.
 */
export function freeSlotsOnMachine(stores: ReadonlyArray<{ services: Services }>, at: Date): number | null {
  if (stores.length === 0) return null;
  return Math.max(...stores.map(({ services }) => freeSlots(services, services.sail.engine(), at)));
}
