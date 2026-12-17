import {
  classifyLink,
  FIRST_STORE,
  runAgentWorking,
  UNSEEN_MS,
  type AgentSessionSnapshot,
  type LinkStatusReply,
  type MachineLoad,
  type SailRun,
  type T3ThreadSnapshot,
  type TaskLink,
} from "@repo/contracts";
import type { OthersOnMachine } from "../sail/limits.ts";
import { freeSlots, startOfDay, STARTS_AGENTS } from "../sail/limits.ts";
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
    others.active += runnerAgentsAtWork(store.services, store.seen, at);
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
  stores: ReadonlyArray<StoreAtWork>,
  at: Date,
): Pick<MachineLoad, "freeSlots" | "byBoard"> | null {
  if (stores.length === 0) return null;
  const byBoard: Record<string, number> = {};
  for (const { boardId, services, seen } of stores) {
    byBoard[boardId ?? FIRST_STORE] = freeSlots(
      services,
      services.sail.engine(),
      at,
      runnerWorkingAgents(services, seen, at),
    );
  }
  return { freeSlots: Math.max(...Object.values(byBoard)), byBoard };
}

/** A board's store on this machine, and what it last read of the agents its runs started. */
export interface StoreAtWork {
  boardId: string | null;
  services: Services;
  seen: SeenAgents;
}

interface Seen<T> {
  snapshot: T;
  at: string;
}

/**
 * What this runner last read of the T3 threads and sessions its runs started, each time Cortex asked (linkStatus, on
 * every hand-back pass for the tasks it holds here). A runner keeps no tasks and so no links (ADR 0042): this is how it
 * knows that an agent its run started is still at work.
 */
export interface SeenAgents {
  record(reply: LinkStatusReply, at: Date): void;
  thread(threadId: string): Seen<T3ThreadSnapshot> | undefined;
  session(sessionId: string): Seen<AgentSessionSnapshot> | undefined;
}

/** Past this many, the oldest readings go: one stops counting ten minutes after its last reading anyway (linksOf). */
const SEEN_MAX = 500;

export function createSeenAgents(): SeenAgents {
  const threads = new Map<string, Seen<T3ThreadSnapshot>>();
  const sessions = new Map<string, Seen<AgentSessionSnapshot>>();
  const put = <T>(map: Map<string, Seen<T>>, key: string, seen: Seen<T>) => {
    map.delete(key);
    map.set(key, seen);
    if (map.size > SEEN_MAX) map.delete(map.keys().next().value!);
  };
  return {
    record(reply, at) {
      const iso = at.toISOString();
      for (const { threadId, snapshot } of reply.threads) put(threads, threadId, { snapshot, at: iso });
      for (const { sessionId, snapshot } of reply.sessions)
        put(sessions, sessionId.toLowerCase(), { snapshot, at: iso });
    },
    thread: (threadId) => threads.get(threadId),
    session: (sessionId) => sessions.get(sessionId.toLowerCase()),
  };
}

/** How many of the latest runs of each agent automation are read for agents still at work. */
const RECENT_RUNS = 200;

/**
 * The agents this runner's Start planned and Task sessions runs started that are still at work: a T3 or terminal run
 * ends once its thread or terminal is up, so `usage` no longer counts it. Read as Cortex reads a task's run
 * (`runAgentWorking`), from the runner's own runs and what it last read of their threads and sessions (SeenAgents),
 * with no task: a runner has none. So a Done task's thread that still works counts here, though Cortex's
 * `machineWorkingAgents` frees its slot: it still uses the machine until it stops.
 */
export function runnerWorkingAgents(services: Services, seen: SeenAgents, at: Date): number {
  const now = at.getTime();
  return [...STARTS_AGENTS]
    .flatMap((automation) => services.sail.history({ automation, limit: RECENT_RUNS }).runs)
    .filter((run) => !run.dryRun && run.status !== "queued" && run.status !== "running")
    .filter((run) => runAgentWorking({ links: linksOf(run, seen, now) }, run, now)).length;
}

/**
 * The thread or session a run started, as the link a task would have on Cortex, with what was last read of it. A
 * reading older than `UNSEEN_MS` is dropped: Cortex asks on every pass while it holds the task, so one it stopped asking
 * about (handed back, taken, deleted) would otherwise count as busy for good. With no reading, a run that ended over
 * ten minutes ago counts no more.
 */
function linksOf(run: SailRun, seen: SeenAgents, now: number): TaskLink[] {
  const base = { id: run.id, label: null, createdAt: run.startedAt ?? run.createdAt };
  const fresh = <T extends { at: string }>(read: T | undefined) =>
    read && now - Date.parse(read.at) < UNSEEN_MS ? read : undefined;
  if (run.runner === "t3" && run.threadUrl) {
    const link = classifyLink(run.threadUrl);
    if (link?.kind !== "t3_thread" || !link.ref) return [];
    const read = fresh(seen.thread(link.ref.threadId));
    // Only what t3RunWorking reads is filled in.
    return [
      {
        ...base,
        kind: "t3_thread",
        url: run.threadUrl,
        ref: link.ref,
        snapshot: read?.snapshot ?? null,
        syncedAt: read?.at ?? null,
      },
    ] as unknown as TaskLink[];
  }
  if (run.runner === "terminal" && run.sessionId) {
    const read = fresh(seen.session(run.sessionId));
    return [
      {
        ...base,
        kind: "agent_session",
        url: "",
        ref: { sessionId: run.sessionId },
        snapshot: read?.snapshot ?? null,
        syncedAt: read?.at ?? null,
      },
    ] as unknown as TaskLink[];
  }
  return [];
}

/** Every agent Sail has at work in this store: its runs, and the threads and sessions they started that still work. */
export function runnerAgentsAtWork(services: Services, seen: SeenAgents, at: Date): number {
  const agents = services.sail
    .automations()
    .filter((a) => a.needsAgent)
    .map((a) => a.key);
  return services.sail.usage(agents, new Date(0).toISOString()).active + runnerWorkingAgents(services, seen, at);
}
