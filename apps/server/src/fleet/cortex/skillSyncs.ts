import {
  skillHarnesses,
  SKILL_READ_OPERATION,
  SKILLS_SYNC_OPERATION,
  SkillReadResult,
  SkillsSyncResult,
  type MachineSkillSync,
  type SkillSyncHarness,
} from "@repo/contracts";
import { createHash } from "node:crypto";
import type { EventBus } from "../../bus.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import { messageOf, type Logger } from "../../integrations/util.ts";
import type { FleetIntegration } from "./index.ts";
import type { RemoteWork } from "./remoteWork.ts";

// Cortex's side of the board's skills (docs/features/mcp.md#the-boards-skills): it sends each connected machine the
// whole list it should have (services/skills.ts forMachine) as the task-less `skills.sync` job, when the machine
// connects, after a skill or a choice changes, when the providers switched on change, and from Sync now; and keeps what
// each machine answered, in memory, for the Fleet card and Settings › Agents › Skills.

/**
 * A machine that connects again within this long of its last sync isn't synced again for it, unless what it should have
 * changed since or that sync failed.
 */
const ON_CONNECT_EVERY_MS = 30 * 60_000;
/** Changes saved together (an import, a few switches) go to the machines as one sync. */
const CHANGES_SETTLE_MS = 500;

export interface SkillSyncs {
  /** Each of the board's machines, with its last sync and the choices made for it. */
  list(): MachineSkillSync[];
  get(machineId: string): MachineSkillSync;
  /**
   * Sends the machine its skills now (Sync now), writing those in `overwrite` over changes made there by hand.
   * Resolves once it answered; a sync that fails is in the result's `error`. Throws CONFLICT for a machine that
   * isn't connected or can't take one.
   */
  sync(machineId: string, opts?: { overwrite?: readonly string[] }): Promise<MachineSkillSync>;
  /**
   * The machine is connected: synced unless it was in the last half hour, and what it should have is what that sync
   * sent.
   */
  connected(machineId: string): void;
  /** Every connected machine is synced again, once changes stop for a moment. */
  changed(): void;
  /** One of the machine's own skills (`skill.read`); null when it has none of that name. */
  read(machineId: string, name: string): Promise<{ name: string; body: string } | null>;
  /** The agent apps the skills go in: those of the providers switched on. */
  harnesses(): SkillSyncHarness[];
  stop(): void;
  /** Settles once every sync going has ended; for tests. */
  idle(): Promise<void>;
}

interface Entry {
  result: SkillsSyncResult | null;
  syncedAt: string | null;
  /** When a sync was last started, done or not. */
  triedAt: number;
  error: string | null;
  running: Promise<void> | null;
  /** Asked for again while one ran: the list it sent may be out of date already. */
  again: boolean;
  /** Skills to write over changes made by hand, asked for by Sync now: only ever the next sync's. */
  overwrite: Set<string>;
  /** What the last sync that finished sent, hashed: a machine away since a change gets it on connect. */
  sent: string | null;
}

export function createSkillSyncs(deps: {
  services: () => Services;
  fleet: Pick<FleetIntegration, "list" | "can">;
  work: Pick<RemoteWork, "taskless">;
  bus: EventBus;
  now?: () => number;
  log?: Logger;
}): SkillSyncs {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;
  const entries = new Map<string, Entry>();
  let settle: NodeJS.Timeout | null = null;
  const changed = () => deps.bus.publish({ type: "fleet.changed" });

  const entryOf = (machineId: string): Entry => {
    let entry = entries.get(machineId);
    if (!entry) {
      entry = {
        result: null,
        syncedAt: null,
        triedAt: 0,
        error: null,
        running: null,
        again: false,
        overwrite: new Set(),
        sent: null,
      };
      entries.set(machineId, entry);
    }
    return entry;
  };

  const harnesses = () => skillHarnesses(deps.services().settings.get());

  /** The arguments of a sync of the machine now, but Overwrite, with their hash. */
  const listFor = (machineId: string) => {
    const list = { skills: deps.services().skills.forMachine(machineId), harnesses: harnesses() };
    return { list, hash: createHash("sha256").update(JSON.stringify(list)).digest("hex") };
  };

  const connectedIds = () =>
    deps.fleet
      .list()
      .machines.filter((m) => m.connection === "connected")
      .map((m) => m.id);

  const viewOf = (machineId: string, machineName: string): MachineSkillSync => {
    const entry = entries.get(machineId);
    const state: MachineSkillSync["state"] =
      deps.fleet.can(machineId, "skills") === false
        ? "unsupported"
        : entry?.running
          ? "syncing"
          : entry?.error
            ? "failed"
            : entry?.result
              ? "synced"
              : "never";
    return {
      machineId,
      machineName,
      state,
      syncedAt: entry?.syncedAt ?? null,
      error: entry?.error ?? null,
      harnesses: entry?.result?.harnesses ?? [],
      others: entry?.result?.others ?? [],
      choices: deps.services().skills.choices(machineId),
    };
  };

  const run = (machineId: string): Promise<void> => {
    const entry = entryOf(machineId);
    if (entry.running) {
      entry.again = true;
      return entry.running;
    }
    entry.triedAt = now();
    entry.running = (async () => {
      // Read inside: a machine removed while a sync waited to run again is no reason to throw where nobody catches.
      let machineName = machineId;
      const overwrite = [...entry.overwrite];
      try {
        machineName = deps.services().fleet.get(machineId).name;
        const { list, hash } = listFor(machineId);
        const raw = await deps.work.taskless(machineId, { scope: "machine" }, SKILLS_SYNC_OPERATION, {
          ...list,
          overwrite,
        });
        entry.result = SkillsSyncResult.parse(raw);
        entry.syncedAt = new Date(now()).toISOString();
        entry.error = null;
        entry.sent = hash;
      } catch (error) {
        entry.error = `Couldn't sync the skills on ${machineName}: ${messageOf(error).replace(/[.\s]+$/, "")}.`;
        log.warn(`[skills] ${entry.error}`);
      } finally {
        // Asked of this sync alone, done or not: a later one, by itself, never writes over what the user changed there
        // meanwhile.
        for (const name of overwrite) entry.overwrite.delete(name);
        entry.running = null;
        changed();
      }
      if (entry.again) {
        entry.again = false;
        await run(machineId);
      }
    })();
    changed();
    return entry.running;
  };

  const syncable = (machineId: string): boolean =>
    deps.fleet.can(machineId, "skills") === true && connectedIds().includes(machineId);

  const machineName = (machineId: string) => deps.services().fleet.get(machineId).name;

  return {
    list: () => deps.fleet.list().machines.map((m) => viewOf(m.id, m.name)),

    get: (machineId) => viewOf(machineId, machineName(machineId)),

    async sync(machineId, { overwrite = [] } = {}) {
      const name = machineName(machineId);
      if (deps.fleet.can(machineId, "skills") === false) {
        throw new AppError("CONFLICT", `${name} runs a version from before skill sync; update it first`);
      }
      if (!connectedIds().includes(machineId)) throw new AppError("CONFLICT", `${name} isn't connected`);
      const entry = entryOf(machineId);
      for (const skill of overwrite) entry.overwrite.add(skill);
      await run(machineId);
      // Joined a sync already going: the one asked for follows it.
      if (entry.running) await entry.running;
      return viewOf(machineId, name);
    },

    connected(machineId) {
      if (!syncable(machineId)) return;
      const entry = entries.get(machineId);
      if (entry?.running) return;
      const recent = entry && now() - entry.triedAt < ON_CONNECT_EVERY_MS;
      if (recent && !entry.error && entry.sent === listFor(machineId).hash) return;
      void run(machineId);
    },

    changed() {
      if (settle) clearTimeout(settle);
      settle = setTimeout(() => {
        settle = null;
        for (const id of connectedIds()) if (syncable(id)) void run(id);
      }, CHANGES_SETTLE_MS);
      settle.unref?.();
    },

    async read(machineId, name) {
      const machine = machineName(machineId);
      if (deps.fleet.can(machineId, "skills") === false) {
        throw new AppError("CONFLICT", `${machine} runs a version that can't read its skills for the board; update it`);
      }
      const raw = await deps.work.taskless(machineId, { scope: "machine" }, SKILL_READ_OPERATION, { name });
      return SkillReadResult.parse(raw).skill;
    },

    harnesses,

    stop() {
      if (settle) clearTimeout(settle);
      settle = null;
    },

    async idle() {
      const busy = () => settle !== null || [...entries.values()].some((e) => e.running);
      while (busy()) {
        if (settle) await new Promise((resolve) => setTimeout(resolve, CHANGES_SETTLE_MS + 10));
        await Promise.all([...entries.values()].flatMap((e) => (e.running ? [e.running] : [])));
      }
    },
  };
}
