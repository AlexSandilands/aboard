import { SAIL_ACTIVE_STATUSES, taskLabel } from "@repo/contracts";
import type { MachineRecord } from "../db/repos/fleet.ts";
import { AppError } from "../errors.ts";
import { approveMachineReplaced } from "./approvals.ts";
import type { Core } from "./core.ts";
import type { DevicesService } from "./devices.ts";
import type { HoldsService } from "./holds.ts";
import type { JoinCodesService } from "./joinCodes.ts";
import type { SailService } from "./sail.ts";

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
   * Another board of the server replaced the machine (ADR 0038), whose record here has taken over the new install as it
   * followed the server's list: what the old install held for this board comes back, and its runs end.
   */
  followed(machineId: string, actor: string): void;
}

const connectsItself = (machine: MachineRecord): boolean => machine.routes.some((r) => r.kind === "socket");

export function createReplacementsService(
  core: Core,
  deps: {
    devices: DevicesService;
    joinCodes: JoinCodesService;
    holds: () => HoldsService;
    sail: () => Pick<SailService, "endMachineRuns">;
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
    if (!connectsItself(old)) {
      return `This board reaches ${old.name} itself, so it can't be replaced. Remove it instead.`;
    }
    if (!connectsItself(fresh)) {
      return `This board reaches ${fresh.name} itself. Only a machine that joined with a code can replace another.`;
    }
    if (!old.disconnectedAt) {
      return `${old.name} was still in contact in the last few minutes. If its old install is gone, wait until it counts as disconnected, after five minutes of silence.`;
    }
    if (repos.holds.forMachine(fresh.id).length > 0) {
      return `${fresh.name} has tasks of its own: ${named(fresh.id)}. Take them back to the board first.`;
    }
    if (repos.sailRuns.withStatus(SAIL_ACTIVE_STATUSES).some((run) => run.machine?.id === fresh.id)) {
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

  return {
    refusal,

    followed(machineId, actor) {
      core.write((fx) => {
        const old = repos.fleet.get(machineId);
        if (!old) return;
        settleOld(old, actor);
        for (const task of repos.tasks.list({ status: "planned" })) fx.task(task.id);
      });
    },

    candidate(fresh) {
      const base = /^(.+) \d+$/.exec(fresh.name)?.[1]?.toLowerCase();
      if (base === undefined || !connectsItself(fresh)) return null;
      const alike = repos.fleet.all().filter((machine) => {
        const name = machine.name.toLowerCase();
        const same = name === base || (name.startsWith(`${base} `) && /^\d+$/.test(name.slice(base.length + 1)));
        return same && machine.id !== fresh.id && machine.createdAt <= fresh.createdAt && connectsItself(machine);
      });
      return alike.find((machine) => machine.disconnectedAt) ?? alike[0] ?? null;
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
        const revoked = new Set([
          ...old.routes.flatMap((r) => (r.kind === "socket" ? [r.deviceId] : [])),
          ...deps.devices.ofInstance(old.instanceId).map((d) => d.id),
        ]);
        for (const id of revoked) if (deps.devices.active(id)) deps.devices.revoke(id);

        // An install has one record: the new one's goes before the old one's says the same.
        repos.fleet.give(fresh.id, old.id);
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
          replacedAt: core.now().toISOString(),
          lastSeenAt: fresh.lastSeenAt,
          disconnectedAt: fresh.disconnectedAt,
        };
        repos.fleet.update(machine);
        for (const device of deps.devices.ofInstance(machine.instanceId)) deps.devices.rename(device.id, machine.name);
        deps.joinCodes.replaced(fresh.id, machine);
        approveMachineReplaced(repos, fresh.id);
        // Which machine each runs on has another name, or is reachable again.
        for (const task of repos.tasks.list({ status: "planned" })) fx.task(task.id);
        return { machine, revoked: [...revoked] };
      });
    },
  };
}
