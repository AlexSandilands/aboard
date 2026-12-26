import { DISCONNECT_AFTER_MS, HEARTBEAT_EVERY_MS } from "@repo/contracts";
import type { Services } from "../../services/types.ts";
import { elapsed, logInfo, messageOf, type Logger } from "../../integrations/util.ts";
import { track } from "../../integrations/loopMonitor.ts";

// When a machine counts as disconnected (docs/features/fleet.md#disconnected-machines): nothing heard from it for five
// minutes, over whichever route. Anything it says is contact: its heartbeat, an answer to a call, a check of its link.

/** How often the machines are looked at. */
const LOOK_EVERY_MS = 15_000;
/**
 * A look this late means the board itself was away (the computer slept), not the machines: they start over. Well above
 * what a busy event loop costs.
 */
const AWAY_MS = 60_000;
/** Heard from this recently, a machine counts as online for its uptime: two heartbeats and a bit. */
const ONLINE_WITHIN_MS = 2 * HEARTBEAT_EVERY_MS + 30_000;
/** How often the time each machine was online is written down (ADR 0039). */
const UPTIME_EVERY_MS = 5 * 60_000;

export interface MachineContact {
  /** The machine was just heard from. Never throws. */
  heard(machineId: string): void;
  /** Marks the machines that have been quiet too long. Runs by itself once started. */
  look(): void;
  start(): void;
  /** Writes down the machines' time online so far: before their board becomes read-only, as `stop` is then too late. Never throws. */
  saveUptime(): void;
  stop(): void;
}

export function createMachineContact(deps: {
  services: () => Pick<Services, "fleet" | "disconnects">;
  uptimeEveryMs?: number;
  disconnectAfterMs?: number;
  lookEveryMs?: number;
  now?: () => number;
  /** After a machine was marked as disconnected, or no longer is. */
  changed?: () => void;
  log?: Logger;
}): MachineContact {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;
  const afterMs = deps.disconnectAfterMs ?? DISCONNECT_AFTER_MS;
  const everyMs = deps.lookEveryMs ?? LOOK_EVERY_MS;
  /** Kept in memory: a board that starts has heard from nobody, and gives every machine the whole time again. */
  const heardAt = new Map<string, number>();
  let since = now();
  let lookedAt = now();
  let timer: NodeJS.Timeout | null = null;
  // The time watched, and each machine's part of it online, since they were last written down.
  let watched = 0;
  const online = new Map<string, number>();
  let notedAt = now();

  const noteUptime = (at: number, force = false): void => {
    if (watched === 0 || (!force && at - notedAt < (deps.uptimeEveryMs ?? UPTIME_EVERY_MS))) return;
    deps.services().fleet.noteUptime(online, watched, new Date(at));
    watched = 0;
    online.clear();
    notedAt = at;
  };

  const look = (): void => {
    const at = now();
    const away = at - lookedAt > everyMs + AWAY_MS;
    if (away) {
      heardAt.clear();
      since = at;
    }
    const step = away ? 0 : Math.max(0, at - lookedAt);
    lookedAt = at;
    const { fleet, disconnects } = deps.services();
    const machines = fleet.list();
    const known = new Set(machines.map((m) => m.id));
    for (const id of heardAt.keys()) if (!known.has(id)) heardAt.delete(id);
    // Only the time the board itself was up and looking counts, for or against a machine.
    if (step > 0) {
      watched += step;
      for (const machine of machines) {
        const heard = heardAt.get(machine.id);
        if (heard !== undefined && at - heard <= ONLINE_WITHIN_MS) {
          online.set(machine.id, (online.get(machine.id) ?? 0) + step);
        }
      }
    }
    noteUptime(at);
    for (const machine of machines) {
      // One paired since the board started counts from then.
      const quietFor = at - Math.max(heardAt.get(machine.id) ?? since, Date.parse(machine.createdAt));
      if (machine.disconnectedAt || quietFor < afterMs || !disconnects.disconnected(machine.id)) continue;
      logInfo(log, "fleet", `${machine.name} counts as disconnected: nothing heard from it for ${elapsed(quietFor)}`);
      deps.changed?.();
    }
  };

  const saveUptime = (): void => {
    try {
      noteUptime(now(), true);
    } catch (error) {
      log.warn(`[fleet] couldn't write down how long the machines were online: ${messageOf(error)}`);
    }
  };

  return {
    look,
    saveUptime,
    heard(machineId) {
      heardAt.set(machineId, now());
      try {
        if (!deps.services().disconnects.reconnected(machineId)) return;
        logInfo(log, "fleet", `${deps.services().fleet.get(machineId).name} is back`);
        deps.changed?.();
      } catch (error) {
        log.warn(`[fleet] couldn't note that a machine is back: ${messageOf(error)}`);
      }
    },
    start() {
      if (timer) return;
      heardAt.clear();
      since = now();
      lookedAt = since;
      notedAt = since;
      watched = 0;
      online.clear();
      timer = setInterval(() => {
        try {
          track("look for disconnected machines", look);
        } catch (error) {
          log.warn(`[fleet] couldn't look for disconnected machines: ${messageOf(error)}`);
        }
      }, everyMs).unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      saveUptime();
    },
  };
}
