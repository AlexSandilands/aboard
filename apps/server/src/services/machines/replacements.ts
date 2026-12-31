import { notStartedYet, taskLabel } from "@repo/contracts";
import type { MachineRecord } from "../../db/repos/fleet.ts";
import { AppError } from "../../errors.ts";
import { approveMachineReplaced } from "../approvals.ts";
import type { Core, Effects } from "../core.ts";
import type { DevicesService } from "../access/devices.ts";
import type { HoldsService } from "./holds.ts";
import type { JoinCodesService } from "./joinCodes.ts";
import type { SailService } from "../sail.ts";

// A new install in the place of a machine that was wiped (docs/features/fleet.md#replacing-a-machine, ADR 0031): the old
// machine's record stays, so everything that names it does too, and takes over who the new one is and how it connects.

/** How many tasks a refusal names before it only counts them. */
const NAMED_TASKS = 5;

export interface Replaced {
  machine: MachineRecord;
  /** The old install's credentials, revoked: whatever connection one opened is to be ended. */
  revoked: string[];
}

export interface ReplacementsService {
  /**
   * The machine `fresh` looks like a new install of, by its name: "engine 2" was given its number because the board
   * had an "engine". Only a hint, for the user to confirm. One that can be replaced now goes before one that can't.
   * Worked out from the machines once until one of them changes, being heard from aside: `lastSeenAt` may be old.
   */
  candidate(fresh: MachineRecord): MachineRecord | null;
  /** Why `fresh` can't take the place of `old` now, as a sentence that says what to do; null when it can. */
  refusal(old: MachineRecord, fresh: MachineRecord): string | null;
  /**
   * Puts the install of `freshId` in the place of `oldId`, in one write. `freshId` is gone afterwards. Asked again for
   * an install already in that place, it answers as the first time and changes nothing. Throws CONFLICT with `refusal`.
   */
  replace(oldId: string, fresh: { id: string; instanceId: string }, actor: string): Replaced;
  /**
   * This board heard that the install it knows as the machine `freshId` has the place of `oldId` on the server's list
   * (another board replaced it, ADR 0038): what names it here names `oldId` from now on, as in `replace`, before this
   * board lets go of `freshId`. Nothing when it doesn't have both.
   */
  tookPlace(oldId: string, freshId: string): void;
  /**
   * Another board of the server replaced the machine (ADR 0038), whose record here has taken over the new install as it
   * followed the server's list: what the old install held for this board comes back, and its runs end.
   */
  followed(machineId: string, actor: string): void;
}

/** "engine" for "Engine 2"; null for a name with no number after it. */
const unnumbered = (name: string): string | null => /^(.+) \d+$/.exec(name)?.[1]?.toLowerCase() ?? null;

export function createReplacementsService(
  core: Core,
  deps: {
    devices: DevicesService;
    joinCodes: JoinCodesService;
    holds: () => HoldsService;
    sail: () => Pick<SailService, "endMachineRuns" | "hasRunsOn">;
  },
): ReplacementsService {
  const { repos } = core;

  const named = (machineId: string): string => {
    const tasks = repos.tasks.getMany(repos.holds.forMachine(machineId).map((hold) => hold.taskId));
    const labels = tasks.slice(0, NAMED_TASKS).map(taskLabel);
    const more = tasks.length - labels.length;
    return labels.join(", ") + (more > 0 ? ` and ${more} more` : "");
  };

  const refusal: ReplacementsService["refusal"] = (old, fresh) => {
    if (!old.disconnectedAt) {
      return `${old.name} was still in contact in the last few minutes. If its old install is gone, wait until it counts as disconnected, after five minutes of silence.`;
    }
    if (repos.holds.forMachine(fresh.id).length > 0) {
      return `${fresh.name} has tasks of its own: ${named(fresh.id)}. Take them back to the board first.`;
    }
    if (deps.sail().hasRunsOn(fresh.id)) {
      return `${fresh.name} has a Sail run going. Wait until it has finished.`;
    }
    return null;
  };

  /** What the old install of a replaced machine held comes back, and its runs end: nothing will ever end them now. */
  const settleOld = (old: MachineRecord, actor: string): void => {
    deps.holds().comeBackReplaced(old.id, actor);
    deps.sail().endMachineRuns(old.id, `${old.name} was replaced by a new install before this run finished`);
    repos.sailRuns.forgetUnreachable(old.id);
  };

  /** Everything that names `freshId` names `oldId` from now on, approvals too, and open pages are told what that changed. */
  const give = (freshId: string, oldId: string, fx: Effects): void => {
    const changed = repos.fleet.give(freshId, oldId);
    approveMachineReplaced(repos, freshId, oldId);
    for (const id of changed.projects) fx.project(id);
    // An epic's choice shows on its tasks. Not a started one: its choice no longer shows, and marked in the owner's write
    // it would pass for approved where an agent has since changed what it follows.
    for (const task of [...repos.tasks.getMany(changed.tasks), ...repos.tasks.childrenOf(changed.tasks)]) {
      if (task.kind === "epic" || notStartedYet(task.status)) fx.task(task.id);
    }
  };

  /**
   * By the name without its number, and by the whole name: "engine 2" is one of the "engine"s, and what "engine 2 3" may
   * be a new install of.
   */
  let alike: { of: readonly MachineRecord[]; byName: ReadonlyMap<string, MachineRecord[]> } | null = null;
  const machinesByName = (): ReadonlyMap<string, MachineRecord[]> => {
    const machines = repos.fleet.allButSeen();
    if (alike?.of === machines) return alike.byName;
    const byName = new Map<string, MachineRecord[]>();
    for (const machine of machines) {
      const base = unnumbered(machine.name);
      for (const name of base === null ? [machine.name.toLowerCase()] : [machine.name.toLowerCase(), base]) {
        const others = byName.get(name);
        if (others) others.push(machine);
        else byName.set(name, [machine]);
      }
    }
    alike = { of: machines, byName };
    return byName;
  };

  return {
    refusal,

    tookPlace(oldId, freshId) {
      if (!repos.fleet.get(oldId) || !repos.fleet.get(freshId)) return;
      core.write((fx) => give(freshId, oldId, fx));
    },

    followed(machineId, actor) {
      core.write((fx) => {
        const old = repos.fleet.get(machineId);
        if (!old) return;
        settleOld(old, actor);
        for (const task of repos.tasks.list({ status: "planned" })) fx.task(task.id);
      });
    },

    candidate(fresh) {
      const base = unnumbered(fresh.name);
      if (base === null) return null;
      const before = (machine: MachineRecord) => machine.id !== fresh.id && machine.createdAt <= fresh.createdAt;
      const others = machinesByName().get(base) ?? [];
      return others.find((machine) => machine.disconnectedAt && before(machine)) ?? others.find(before) ?? null;
    },

    replace(oldId, { id: freshId, instanceId }, actor) {
      return core.write((fx) => {
        const old = repos.fleet.get(oldId);
        if (!old) throw new AppError("NOT_FOUND", `Machine not found: ${oldId}`);
        const fresh = repos.fleet.get(freshId);
        if (!fresh) {
          // A second click, or the answer to the first got lost.
          if (old.instanceId === instanceId) return { machine: old, revoked: [] };
          throw new AppError("NOT_FOUND", `Machine not found: ${freshId}`);
        }
        if (fresh.instanceId !== instanceId || fresh.id === old.id) {
          throw new AppError("CONFLICT", "The Fleet changed meanwhile. Look at it again.");
        }
        const why = refusal(old, fresh);
        if (why) throw new AppError("CONFLICT", why);

        // The old install first, while the record still says which one that is.
        settleOld(old, actor);
        deps.holds().forgetInstall(old);
        const revoked = new Set([
          ...old.routes.flatMap((r) => (r.kind === "socket" ? [r.deviceId] : [])),
          ...deps.devices.ofInstance(old.instanceId).map((d) => d.id),
        ]);
        for (const id of revoked) if (deps.devices.active(id)) deps.devices.revoke(id);

        // An install has one record: the new one's goes before the old one's says the same.
        give(fresh.id, old.id, fx);
        repos.fleet.delete(fresh.id);
        const ways = new Set(fresh.routes.map((r) => JSON.stringify(r)));
        const machine: MachineRecord = {
          ...old,
          instanceId: fresh.instanceId,
          // Its way in first. An SSH login or an address the user added for the old one is likely the new one's too.
          routes: [...fresh.routes, ...old.routes.filter((r) => r.kind !== "socket" && !ways.has(JSON.stringify(r)))],
          version: fresh.version,
          protocolVersion: fresh.protocolVersion,
          platform: fresh.platform,
          logins: fresh.logins,
          timeZone: fresh.timeZone,
          kind: fresh.kind,
          replacedAt: core.now().toISOString(),
          lastSeenAt: fresh.lastSeenAt,
          disconnectedAt: fresh.disconnectedAt,
        };
        repos.fleet.update(machine);
        for (const device of deps.devices.ofInstance(machine.instanceId)) deps.devices.rename(device.id, machine.name);
        deps.joinCodes.replaced(fresh.id, machine);
        // Which machine each runs on has another name, or is reachable again.
        for (const task of repos.tasks.list({ status: "planned" })) fx.task(task.id);
        return { machine, revoked: [...revoked] };
      });
    },
  };
}
