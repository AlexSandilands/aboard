import { FIRST_STORE, type MachineLoad } from "@repo/contracts";
import type { OthersOnMachine } from "../sail/limits.ts";
import { freeSlots, startOfDay } from "../sail/limits.ts";
import { agentsAtWork, workingAgents } from "../sail/automations/startPlanned.ts";
import type { Services } from "../services/types.ts";
import type { RunnerScope } from "./types.ts";

// The machine's limits hold for every board's store together (ADR 0038): each store's Sail counts what the others use.

/** What the runner's other stores use of the machine now: agents at work, and today's runs and spend. */
export function othersOnMachine(runner: Pick<RunnerScope, "boardId" | "stores">, at: Date): OthersOnMachine {
  // None waits for a turn: a store holds no Planned tasks of its board's (ADR 0042), so none asks for a slot ahead.
  const others: OthersOnMachine = { active: 0, started: 0, spendUsd: 0, waiting: 0 };
  for (const store of runner.stores()) {
    if (store.boardId === runner.boardId) continue;
    const { sail } = store.services;
    const agents = sail
      .automations()
      .filter((a) => a.needsAgent)
      .map((a) => a.key);
    const today = sail.usage(agents, startOfDay(at));
    others.active += agentsAtWork(store.services, at);
    others.started += today.started;
    others.spendUsd += today.spendUsd;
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
