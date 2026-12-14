import { DISCONNECT_AFTER_MS } from "@repo/contracts";
import type { Services } from "../../services/types.ts";
import { elapsed, logInfo, messageOf, type Logger } from "../util.ts";

// When a machine counts as disconnected (docs/features/fleet.md#disconnected-machines): nothing heard from it for five
// minutes, over whichever route. Anything it says is contact: its heartbeat, an answer to a call, a check of its link.

/** How often the machines are looked at. */
const LOOK_EVERY_MS = 15_000;
/**
 * A look this late means the board itself was away (the computer slept), not the machines: they start over. Well above
 * what a busy event loop costs.
 */
const AWAY_MS = 60_000;

export interface MachineContact {
  /** The machine was just heard from. Never throws. */
  heard(machineId: string): void;
  /** Marks the machines that have been quiet too long. Runs by itself once started. */
  look(): void;
  start(): void;
  stop(): void;
}

export function createMachineContact(deps: {
  services: () => Pick<Services, "fleet" | "disconnects">;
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

  const look = (): void => {
    const at = now();
    if (at - lookedAt > everyMs + AWAY_MS) {
      heardAt.clear();
      since = at;
    }
    lookedAt = at;
    const { fleet, disconnects } = deps.services();
    const machines = fleet.list();
    const known = new Set(machines.map((m) => m.id));
    for (const id of heardAt.keys()) if (!known.has(id)) heardAt.delete(id);
    for (const machine of machines) {
      // One paired since the board started counts from then.
      const quietFor = at - Math.max(heardAt.get(machine.id) ?? since, Date.parse(machine.createdAt));
      if (machine.disconnectedAt || quietFor < afterMs || !disconnects.disconnected(machine.id)) continue;
      logInfo(log, "fleet", `${machine.name} counts as disconnected: nothing heard from it for ${elapsed(quietFor)}`);
      deps.changed?.();
    }
  };

  return {
    look,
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
      timer = setInterval(() => {
        try {
          look();
        } catch (error) {
          log.warn(`[fleet] couldn't look for disconnected machines: ${messageOf(error)}`);
        }
      }, everyMs).unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
