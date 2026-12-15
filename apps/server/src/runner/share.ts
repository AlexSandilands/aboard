import { FIRST_STORE, type MachineLoad } from "@repo/contracts";
import type { OthersOnMachine } from "../sail/limits.ts";
import { freeSlots, ownAgentHold, startOfDay } from "../sail/limits.ts";
import { agentsAtWork, wouldStart, workingAgents } from "../sail/automations/startPlanned.ts";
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
 * How many more tasks each board's store can start now, sent with the machine's heartbeat for the board's pick on Any
 * machine (ADR 0039): each by its own limits, quiet hours, caps and pause, by this machine's clock, less its agents at
 * work (T3 threads and terminal sessions too), within its turn of the machine's limit for all of them. Each board reads
 * its own store's, so a board whose Sail here is held back isn't picked for another's room. A board takes no more than
 * its own room on top (machineRoom). Null with no store open.
 */
export function freeSlotsOnMachine(
  stores: ReadonlyArray<{ boardId: string | null; services: Services }>,
  at: Date,
): Pick<MachineLoad, "freeSlots" | "byBoard"> | null {
  if (stores.length === 0) return null;
  const byBoard: Record<string, number> = {};
  for (const { boardId, services } of stores) {
    byBoard[boardId ?? FIRST_STORE] = freeSlots(services, services.sail.engine(), at, workingAgents(services, at));
  }
  return { freeSlots: Math.max(...Object.values(byBoard)), byBoard };
}
