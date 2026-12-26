import { JUST_STARTED_MS, type RunAgent, type TaskLink } from "@repo/contracts";
import type { EventBus } from "../../bus.ts";
import type { Services } from "../../services/types.ts";

// This board's part of the agents at work on each machine (contracts' countAgents), kept between reads: every list of
// the machines needs it for each of them, and there may be hundreds. Read again after a change to a task or a run, and
// when a machine whose agents changed was found, everyone who shows them is told.

/** What a board has on a machine: its tasks' session and thread links there, and its runs going there. */
export interface BoardAgents {
  tasks: Array<{ links: TaskLink[] }>;
  runs: RunAgent[];
}

/** Tasks change several times in a row (a step, a link, a status): looked at once they have settled. */
const SETTLE_MS = 500;

/** When a link nothing was read of yet stops counting (`linkedAgents`), or null for one that was. */
const countsUntil = (l: TaskLink): number | null =>
  (l.kind === "t3_thread" || l.kind === "agent_session") && !l.snapshot
    ? Date.parse(l.createdAt) + JUST_STARTED_MS
    : null;

/** What of a link decides whether its agent is at work: the rest of it changes without anyone being told. */
const signOf = ({ tasks, runs }: BoardAgents, now: number): string =>
  JSON.stringify([
    runs,
    tasks.flatMap(({ links }) =>
      links.map((l) =>
        l.kind === "t3_thread"
          ? [
              l.taskId,
              l.url,
              l.snapshot?.status ?? now < countsUntil(l)!,
              l.snapshot?.settled,
              l.snapshot?.archived,
              l.snapshot?.harness,
            ]
          : l.kind === "agent_session"
            ? [l.taskId, l.url, l.snapshot?.status ?? now < countsUntil(l)!, l.snapshot?.inApp]
            : [],
      ),
    ),
  ]);

export interface BoardAgentsReader {
  /** By the machine's id; none for one with nothing on it. */
  all(): ReadonlyMap<string, BoardAgents>;
  start(): void;
  stop(): void;
}

export function createBoardAgents(deps: {
  services: () => Services;
  bus: EventBus;
  /** Agents on these machines started, stopped or changed. `runs`: the runs going there are others than before. */
  changed: (machines: Array<{ id: string; runs: boolean }>) => void;
  settleMs?: number;
}): BoardAgentsReader {
  let kept: Map<string, BoardAgents> | null = null;
  let told = new Map<string, { sign: string; runs: string }>();
  let timer: NodeJS.Timeout | null = null;
  /** For the next link that stops counting by the clock alone, which no change says. */
  let lapse: NodeJS.Timeout | null = null;
  let unfollow: (() => void) | null = null;

  const read = (): Map<string, BoardAgents> => {
    const s = deps.services();
    const found = new Map<string, BoardAgents>();
    const at = (id: string): BoardAgents => {
      const here = found.get(id) ?? { tasks: [], runs: [] };
      found.set(id, here);
      return here;
    };
    const byTask = new Map<string, { links: TaskLink[] }>();
    for (const { machineId, link } of s.links.agentsOnMachines()) {
      let task = byTask.get(link.taskId);
      if (!task) {
        task = { links: [] };
        byTask.set(link.taskId, task);
        at(machineId).tasks.push(task);
      }
      task.links.push(link);
    }
    for (const { machineId, sessionId, threadUrl } of s.sail.runningOnMachines()) {
      at(machineId).runs.push({ sessionId, threadUrl });
    }
    return found;
  };
  // Without the listener nothing would say it is out of date.
  const current = () => (unfollow ? (kept ??= read()) : read());
  const signs = () => {
    const now = Date.now();
    const all = current();
    const ends = [...all.values()]
      .flatMap(({ tasks }) => tasks.flatMap(({ links }) => links.map(countsUntil)))
      .filter((at) => at !== null && at > now) as number[];
    if (lapse) clearTimeout(lapse);
    lapse = ends.length > 0 ? setTimeout(look, Math.min(...ends) - now + 1).unref() : null;
    return new Map([...all].map(([id, here]) => [id, { sign: signOf(here, now), runs: JSON.stringify(here.runs) }]));
  };

  /** Tells of what changed since the last time. */
  function look(): void {
    if (timer) clearTimeout(timer);
    timer = null;
    const now = signs();
    const changed = [...new Set([...told.keys(), ...now.keys()])]
      .filter((id) => told.get(id)?.sign !== now.get(id)?.sign)
      .map((id) => ({ id, runs: (told.get(id)?.runs ?? "[]") !== (now.get(id)?.runs ?? "[]") }));
    told = now;
    if (changed.length > 0) deps.changed(changed);
  }

  return {
    all: current,
    start() {
      if (unfollow) return;
      unfollow = deps.bus.subscribe((event) => {
        if (!["task.upserted", "task.deleted", "sail.changed", "board.reset"].includes(event.type)) return;
        kept = null;
        timer ??= setTimeout(look, deps.settleMs ?? SETTLE_MS).unref();
      });
      told = signs();
    },
    stop() {
      unfollow?.();
      unfollow = null;
      if (timer) clearTimeout(timer);
      if (lapse) clearTimeout(lapse);
      timer = null;
      lapse = null;
      kept = null;
    },
  };
}
