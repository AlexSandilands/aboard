import { z } from "zod";
import type { MachineWait } from "./machineWait.ts";

// Picking a machine for a task set to run on Any machine (docs/features/fleet.md#any-machine, ADR 0039). One rule for
// Sail's start, a start from the board and what the panel shows, so they never disagree. It only reads: whoever asks
// gathers what each machine last said.

/** A machine whose processor is this busy or more is skipped. */
export const PICK_MAX_CPU_BUSY = 0.95;
/** A machine with this share of its memory free or less is skipped. */
export const PICK_MIN_MEMORY_FREE = 0.05;
/** A reading older than this (by the board's clock, when it came in) is stale: it loses ties and skips nothing. */
export const READING_STALE_AFTER_MS = 3 * 60_000;

/** The key in `MachineLoad.byBoard` of the store at the machine's own address: the board it knows the server by. */
export const FIRST_STORE = "";

/**
 * What a machine says of its computer with its heartbeat. `cpuBusy` is the share of the processor in use since its last
 * heartbeat, over every core (0 to 1). `byBoard` is how many more tasks each board's store there can start now, by the
 * machine's own count (its limit, pause and agents at work): keyed by the board's id, and
 * `FIRST_STORE` for the store at its own address. A board reads its own; `freeSlots`, the most of them, is for a board
 * from before `byBoard`. Both absent from a machine that can't say.
 */
export const MachineLoad = z.object({
  cpuBusy: z.number().min(0).max(1),
  cpus: z.number().int().min(1),
  memoryFree: z.number().nonnegative(),
  memoryTotal: z.number().positive(),
  freeSlots: z.number().int().nonnegative().optional(),
  byBoard: z.record(z.string().max(64), z.number().int().nonnegative()).optional(),
});
export type MachineLoad = z.infer<typeof MachineLoad>;

/** A machine as the pick sees it. */
export interface PickCandidate {
  id: string;
  name: string;
  /**
   * Why it can't take the task now, or null when it can: machineWait's, or the board's own (it hasn't said yet which
   * projects it has, it hasn't let go of the task since it lost it).
   */
  wait: Pick<MachineWait, "detail"> | null;
  /** How many more tasks the board may give it now (its room across every board, and what it said itself). */
  freeSlots: number;
  /** Its last reading, and how old it is; null when it has sent none. */
  load: { reading: MachineLoad; ageMs: number } | null;
  /** Whether it is usually on: one heard from most of each day. */
  alwaysOn: boolean;
}

/** Why a machine wasn't picked. */
export type PickSkip = "wait" | "full" | "busy" | "memory";

export type MachinePick =
  | {
      machineId: string;
      name: string;
      /** Why this one, in a sentence with no full stop: "the most free slots (3)". */
      reason: string;
      /** The other machines that could have taken it, best first. */
      runnersUp: string[];
    }
  | {
      machineId: null;
      /** Why none can take it, in a sentence with no full stop. */
      reason: string;
      skipped: Array<{ id: string; name: string; skip: PickSkip; detail: string }>;
    };

/** The pick of a Planned task, with the choice it was made by as it is stored: a page may show another one by now. */
export interface PlannedPick {
  by: string;
  pick: MachinePick;
}

/** `GET /api/machine-picks`: the pick of every Planned task the board picks a machine for, by the task's id. */
export interface PlannedPicks {
  picks: Record<string, PlannedPick>;
}

const percent = (share: number): string => `${Math.round(share * 100)}%`;

const memoryFreeShare = (load: MachineLoad): number => load.memoryFree / load.memoryTotal;

/** How much of its processor and memory is spare, both as shares, added: the higher, the less loaded. */
const spareOf = (load: MachineLoad): number => 1 - load.cpuBusy + memoryFreeShare(load);

const freshOf = (c: PickCandidate): MachineLoad | null =>
  c.load && c.load.ageMs <= READING_STALE_AFTER_MS ? c.load.reading : null;

/** Why a machine with this fresh reading is skipped, or null when it isn't. */
export function overloadOf(load: MachineLoad): "busy" | "memory" | null {
  if (load.cpuBusy >= PICK_MAX_CPU_BUSY) return "busy";
  return memoryFreeShare(load) <= PICK_MIN_MEMORY_FREE ? "memory" : null;
}

/** Why `c` can't be picked, or null when it can. */
function skipOf(c: PickCandidate): { skip: PickSkip; detail: string } | null {
  if (c.wait) return { skip: "wait", detail: c.wait.detail };
  if (c.freeSlots <= 0) return { skip: "full", detail: `${c.name} has no free slot` };
  // Only a fresh reading skips: an old one may no longer hold, and a machine shouldn't be left out for it.
  const load = freshOf(c);
  const skip = load && overloadOf(load);
  if (load && skip === "busy") {
    return { skip, detail: `${c.name}'s processor is ${percent(load.cpuBusy)} busy` };
  }
  if (load && skip === "memory") {
    return { skip, detail: `${c.name} has ${percent(memoryFreeShare(load))} of its memory free` };
  }
  return null;
}

/** Orders two machines that can both take the task: the first one wins. */
function compare(a: PickCandidate, b: PickCandidate): number {
  if (a.alwaysOn !== b.alwaysOn) return a.alwaysOn ? -1 : 1;
  if (a.freeSlots !== b.freeSlots) return b.freeSlots - a.freeSlots;
  const fa = freshOf(a);
  const fb = freshOf(b);
  if (!fa !== !fb) return fa ? -1 : 1;
  if (fa && fb) {
    const spare = spareOf(fb) - spareOf(fa);
    // Readings move a little all the time: a hair's difference is a tie, and goes to the name.
    if (Math.abs(spare) > 0.01) return spare;
  }
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

/** What told the winner from the one after it, in words. */
function reasonOf(winner: PickCandidate, next: PickCandidate | undefined): string {
  const slots = `${winner.freeSlots} free slot${winner.freeSlots === 1 ? "" : "s"}`;
  if (!next) return `the only machine that can take it now (${slots})`;
  if (winner.alwaysOn !== next.alwaysOn) return `always on, unlike ${next.name} (${slots})`;
  if (winner.freeSlots !== next.freeSlots) return `the most free slots (${slots})`;
  const fw = freshOf(winner);
  const fn = freshOf(next);
  if (fw && !fn) return `the same free slots as ${next.name}, whose last reading is ${next.load ? "old" : "missing"}`;
  if (fw && fn && Math.abs(spareOf(fn) - spareOf(fw)) > 0.01) {
    return (
      `the same free slots as ${next.name}, and less loaded (processor ${percent(fw.cpuBusy)} busy, ` +
      `${percent(memoryFreeShare(fw))} of memory free)`
    );
  }
  return `as free as ${next.name}, and first by name`;
}

/**
 * Why none of `skipped` can take the task, in a sentence: each reason once, with the machines it holds for named after it
 * where it doesn't name them itself ("No provider is switched on in Settings → Providers (engine, devbox)").
 */
function noneReason(skipped: Array<{ name: string; detail: string }>, none: string): string {
  if (skipped.length === 0) return none;
  const byDetail = new Map<string, string[]>();
  for (const { name, detail } of skipped) byDetail.set(detail, [...(byDetail.get(detail) ?? []), name]);
  return [...byDetail]
    .map(([detail, names]) => (names.every((n) => detail.includes(n)) ? detail : `${detail} (${names.join(", ")})`))
    .join("; ");
}

/**
 * Picks the machine for a task on Any machine. Skips one that can't take a task now (`wait`), has no free slot, or whose fresh reading says its processor is 95% busy or more or 5% of its memory or less
 * is free. Of the rest: always on first, then the most free slots, then a fresh reading before a stale or missing one,
 * then the most spare processor and memory, then the name. A list of machines (ADR 0054) is fewer candidates, and `none`
 * says why there are none at all.
 */
export function pickMachine(
  candidates: readonly PickCandidate[],
  none = "no machine works for this board yet",
): MachinePick {
  const able: PickCandidate[] = [];
  const skipped: Array<{ id: string; name: string; skip: PickSkip; detail: string }> = [];
  for (const c of candidates) {
    const skip = skipOf(c);
    if (skip) skipped.push({ id: c.id, name: c.name, ...skip });
    else able.push(c);
  }
  const ordered = [...able].sort(compare);
  const [winner, next] = ordered;
  if (!winner) return { machineId: null, reason: noneReason(skipped, none), skipped };
  return {
    machineId: winner.id,
    name: winner.name,
    reason: reasonOf(winner, next),
    runnersUp: ordered.slice(1).map((c) => c.id),
  };
}

/** A day counts towards whether a machine is always on once the board watched it this long. */
export const UPTIME_KNOWN_AFTER_MS = 12 * 3_600_000;
/** A day a machine was online for less than this share of the time watched is a day it was off. */
export const UPTIME_ON_SHARE = 22 / 24;

/**
 * Whether a machine is always on, by its last three days before `today` (YYYY-MM-DD): off on two of them makes it often
 * offline. A day the board watched for under half of counts as neither, so a machine is always on until shown otherwise,
 * and the time the board itself was down counts against nobody (ADR 0039).
 */
export function alwaysOnFrom(
  days: ReadonlyArray<{ day: string; onlineMs: number; watchedMs: number }>,
  today: string,
): boolean {
  const recent = new Set(lastDays(today, 3));
  const off = days.filter(
    (d) => recent.has(d.day) && d.watchedMs >= UPTIME_KNOWN_AFTER_MS && d.onlineMs < d.watchedMs * UPTIME_ON_SHARE,
  ).length;
  return off < 2;
}

/** The `count` days before `today`, as YYYY-MM-DD in UTC. */
export function lastDays(today: string, count: number): string[] {
  const start = Date.parse(`${today}T00:00:00.000Z`);
  return Array.from({ length: count }, (_, i) => new Date(start - (i + 1) * 86_400_000).toISOString().slice(0, 10));
}
