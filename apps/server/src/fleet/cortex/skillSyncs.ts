import {
  builtinSkills,
  heldForUpdateReason,
  skillHarnesses,
  SKILL_HARNESS_LABELS,
  SKILL_READ_OPERATION,
  SKILLS_SYNC_OPERATION,
  SkillReadResult,
  SkillsSyncResult,
  type BoardSkill,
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
import { trackSlow } from "../../integrations/loopMonitor.ts";

// Cortex's side of the board's skills (docs/features/mcp.md#the-boards-skills): it sends each connected machine the
// whole list it should have (services/skills.ts toInstall) as the task-less `skills.sync` job, when the machine
// connects, after a skill changes, when the providers switched on change, and from Sync now; and keeps what
// each machine answered, in memory, for the Fleet card and Settings › Skills.

/**
 * A machine that connects again within this long of its last sync isn't synced again for it, unless what it should have
 * changed since or that sync failed.
 */
const ON_CONNECT_EVERY_MS = 30 * 60_000;
/** Changes saved together (an import, a few switches) go to the machines as one sync. */
const CHANGES_SETTLE_MS = 500;

export interface SkillSyncs {
  /** Each of the board's machines, with its last sync. */
  list(): MachineSkillSync[];
  get(machineId: string): MachineSkillSync;
  /**
   * Sends the machine its skills now (Sync now), writing those in `overwrite` over changes made there by hand, as every
   * sync does with the built-ins.
   * Resolves once it answered; a sync that fails is in the result's `error`. Throws CONFLICT for a machine that
   * isn't connected or can't take one.
   */
  sync(machineId: string, opts?: { overwrite?: readonly string[] }): Promise<MachineSkillSync>;
  /**
   * The machine is connected, or takes work again after an update of Cortex was cancelled: synced unless it was in
   * the last half hour, and what it should have is what that sync sent.
   */
  connected(machineId: string): void;
  /** Every connected machine is synced again, once changes stop for a moment. */
  changed(): void;
  /** One of the machine's own skills (`skill.read`); null when it has none of that name. */
  read(machineId: string, name: string): Promise<{ name: string; body: string } | null>;
  /**
   * Makes a machine's changed copy of a skill the skill, on every machine (Keep that version): the one in the agent app
   * named, which must be named where several have one. Another app's changed copy stays as it is, and still differs.
   * Throws VALIDATION for a built-in, and CONFLICT when the machine has no such copy or can't send it.
   */
  keep(machineId: string, name: string, from?: SkillSyncHarness): Promise<BoardSkill>;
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
  /** The install that sync went to: a replace keeps the machine's id, and the new one has none of the skills. */
  triedOn: string | null;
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
  fleet: Pick<FleetIntegration, "list" | "isConnected" | "can">;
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
        triedOn: null,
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

  /** The arguments of a sync now, but what it writes over, with their hash. */
  const listNow = () => {
    const list = { skills: deps.services().skills.toInstall(), harnesses: harnesses() };
    return { list, hash: createHash("sha256").update(JSON.stringify(list)).digest("hex") };
  };

  const { isConnected } = deps.fleet;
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
        const machine = deps.services().fleet.get(machineId);
        machineName = machine.name;
        entry.triedOn = machine.instanceId;
        // Only the sending: a machine can take long to answer, and would be named in every stall until then.
        const { hash, answer } = trackSlow("skills to a machine", () => {
          const sending = listNow();
          return {
            hash: sending.hash,
            answer: deps.work.taskless(machineId, { scope: "machine" }, SKILLS_SYNC_OPERATION, {
              ...sending.list,
              // A built-in is the app's to change, so one changed on the machine is put right.
              overwrite: [...builtinSkills().map((s) => s.name), ...overwrite],
            }),
          };
        });
        entry.result = SkillsSyncResult.parse(await answer);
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

  /** One that starts nothing until its server has restarted: `connected` is called for it once it is let go. */
  const held = (machineId: string) => deps.services().fleet.heldForUpdate(machineId);

  /** Throws CONFLICT, with its name otherwise, for a machine that can't be asked now. */
  const reachable = (machineId: string): string => {
    const name = machineName(machineId);
    if (deps.fleet.can(machineId, "skills") === false) {
      throw new AppError("CONFLICT", `${name} runs a version from before skill sync; update it first`);
    }
    if (!isConnected(machineId)) throw new AppError("CONFLICT", `${name} isn't connected`);
    return name;
  };

  const syncable = (machineId: string): boolean =>
    deps.fleet.can(machineId, "skills") === true && isConnected(machineId) && !held(machineId);

  const machineName = (machineId: string) => deps.services().fleet.get(machineId).name;

  return {
    list: () => deps.fleet.list().machines.map((m) => viewOf(m.id, m.name)),

    get: (machineId) => viewOf(machineId, machineName(machineId)),

    async sync(machineId, { overwrite = [] } = {}) {
      const name = reachable(machineId);
      if (held(machineId)) throw new AppError("CONFLICT", heldForUpdateReason(name));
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
      const recent =
        entry &&
        entry.triedOn === deps.services().fleet.get(machineId).instanceId &&
        now() - entry.triedAt < ON_CONNECT_EVERY_MS;
      if (recent && !entry.error && entry.sent === listNow().hash) return;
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

    async keep(machineId, name, from) {
      const { skills } = deps.services();
      const skill = skills.get(name);
      if (skill.source === "builtin") {
        throw new AppError("VALIDATION", `${skill.name} comes with the app: a copy changed by hand is put right`);
      }
      const machine = reachable(machineId);
      const changedIn = (entries.get(machineId)?.result?.harnesses ?? []).flatMap((h) =>
        h.differs.some((n) => n.toLowerCase() === skill.name.toLowerCase()) ? [h.harness] : [],
      );
      const harness = from ?? changedIn[0];
      if (!harness || !changedIn.includes(harness)) {
        const where = from ? `in ${SKILL_HARNESS_LABELS[from]} on ${machine}` : `on ${machine}`;
        throw new AppError("CONFLICT", `${skill.name} hasn't been changed ${where}`);
      }
      if (!from && changedIn.length > 1) {
        const apps = changedIn.map((h) => SKILL_HARNESS_LABELS[h]).join(" and ");
        throw new AppError(
          "CONFLICT",
          `${skill.name} was changed in ${apps} on ${machine}: pick whose version to keep`,
        );
      }
      const raw = await deps.work.taskless(machineId, { scope: "machine" }, SKILL_READ_OPERATION, {
        name: skill.name,
        harness,
      });
      const { skill: copy, harness: sentFrom } = SkillReadResult.parse(raw);
      if (!copy) throw new AppError("CONFLICT", `${machine} has no copy of ${skill.name} it can send any more`);
      // An older version reads the first copy it finds, which may be another agent app's: unchanged, or changed otherwise.
      if (changedIn.length > 1 && sentFrom !== harness) {
        throw new AppError("CONFLICT", `${machine} can't say whose version of ${skill.name} it sent: update it first`);
      }
      if (copy.body === skill.body) {
        throw new AppError("CONFLICT", `${machine} sent the server's own version of ${skill.name}: update it first`);
      }
      return skills.update(skill.name, copy.body);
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
