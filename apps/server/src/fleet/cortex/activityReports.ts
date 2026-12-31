import {
  ACTIVITY_READ_INTERVAL_MS,
  ACTIVITY_READ_OPERATION,
  ACTIVITY_STALE_MS,
  ActivityReport,
  type Machine,
} from "@repo/contracts";
import { setImmediate } from "node:timers/promises";
import type { EventBus } from "../../bus.ts";
import type { Services } from "../../services/types.ts";
import { messageOf, type Logger } from "../../integrations/util.ts";
import type { FleetIntegration } from "./index.ts";
import type { RemoteWork } from "./remoteWork.ts";
import { folderTarget } from "../shared/repositoryOf.ts";
import { track } from "../../integrations/loopMonitor.ts";

// The board's schedule of activity reports (docs/features/stats.md#commits): Cortex reads, with the task-less
// `activity.read`, what each connected machine made in each project it has a checkout of and what its agents used:
// hourly, when the machine connects, and when Stats opens on a read older than 15 minutes. One read at a time per
// machine; where a read stopped is stored only with what it brought, so one that fails is sent again from the same place.

/** How often the schedule looks for reads that are due. */
const TICK_MS = 60_000;
/** A read that failed waits this long before the schedule or Stats asks again. */
const FAILED_WAIT_MS = 10 * 60_000;
/** While reads an open Stats page waits for go on, how often it is told of those stored meanwhile. */
const STATS_TELL_MS = 10_000;

export interface ActivityReports {
  /** A pass of the machine's link found it connected: once per time it comes up, every project there is read. */
  connected(machineId: string): void;
  /**
   * Stats is opening: starts reading each machine's activity in these projects (all with none) whose last read is older
   * than 15 minutes, and answers at once whether any of these projects is being read. If so, `stats.changed` is
   * published when those reads have ended.
   */
  freshen(projectIds: readonly string[] | null): boolean;
  start(): void;
  stop(): void;
  /** Settles once every read going has ended; for tests. */
  idle(): Promise<void>;
}

export function createActivityReports(deps: {
  services: () => Services;
  fleet: Pick<FleetIntegration, "list" | "machine" | "can" | "checkouts">;
  work: Pick<RemoteWork, "taskless">;
  bus: Pick<EventBus, "publish">;
  log?: Logger;
  now?: () => number;
}): ActivityReports {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;
  /** Per machine: the projects still to read, and the read going through them. */
  const queued = new Map<string, Set<string>>();
  const running = new Map<string, Promise<void>>();
  /** The machine and project pairs queued or being read. */
  const reading = new Set<string>();
  /** Those of them an open Stats page waits for, and whether one was stored since it was last told. */
  const awaited = new Set<string>();
  let untold = false;
  let tellTimer: NodeJS.Timeout | null = null;
  const failedAt = new Map<string, number>();
  /** Machines read since they last came up. */
  const seen = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  const key = (machineId: string, projectId: string) => `${machineId}\0${projectId}`;

  /** It is connected now and runs a version that reads its activity. Unknown until it has answered: not yet. */
  const readable = (m: Machine) =>
    m.connection === "connected" &&
    deps.fleet.can(m.id, "tasklessJobs") === true &&
    deps.fleet.can(m.id, "activityReports") === true;

  /** The projects the machine has a folder of: a checkout it reported ready, or a project keyed by its folder there. */
  const projectsOn = (machineId: string): string[] => {
    const projects = deps.services().projects.list({ includeArchived: true });
    const known = new Set(projects.map((p) => p.id));
    const ids = new Set(
      (deps.fleet.checkouts(machineId) ?? []).flatMap((c) =>
        c.state === "ready" && known.has(c.projectId) ? [c.projectId] : [],
      ),
    );
    for (const p of projects) if (p.onMachine?.machineId === machineId) ids.add(p.id);
    return [...ids];
  };

  /** Not read for `olderThanMs`, not failed lately, and not queued or being read now. */
  const due = (machineId: string, projectId: string, olderThanMs: number): boolean => {
    if (reading.has(key(machineId, projectId))) return false;
    const failed = failedAt.get(key(machineId, projectId));
    if (failed !== undefined && now() - failed < FAILED_WAIT_MS) return false;
    const stored = deps.services().activity.lastStored(machineId, projectId);
    return stored === null || now() - Date.parse(stored) >= olderThanMs;
  };

  /** Open Stats pages read their numbers again. */
  const tellStats = () => {
    untold = false;
    deps.bus.publish({ type: "stats.changed" });
  };

  /** A read ended, whatever came of it: Stats is told once the last it waits for has. */
  const ended = (pair: string, stored: boolean) => {
    reading.delete(pair);
    if (!awaited.delete(pair)) return;
    untold ||= stored;
    if (awaited.size > 0) return;
    if (tellTimer) clearInterval(tellTimer);
    tellTimer = null;
    tellStats();
  };

  /** Whether it was stored. */
  const readOne = async (machineId: string, projectId: string): Promise<boolean> => {
    const s = deps.services();
    try {
      const asked = s.activity.readArgs(machineId, projectId);
      const raw = await deps.work.taskless(
        machineId,
        { scope: "project", projectId, ...folderTarget(s.projects.get(projectId), machineId) },
        ACTIVITY_READ_OPERATION,
        asked,
      );
      const stored = s.activity.store(machineId, projectId, ActivityReport.parse(raw), asked);
      failedAt.delete(key(machineId, projectId));
      return stored;
    } catch (error) {
      failedAt.set(key(machineId, projectId), now());
      let where = projectId;
      try {
        where = `${s.projects.get(projectId).title} on ${s.fleet.get(machineId).name}`;
      } catch {
        // Gone meanwhile: the ids say enough.
      }
      log.warn(`[activity] couldn't read ${where}: ${messageOf(error)}`);
      return false;
    }
  };

  /** Adds the projects to the machine's queue, and answers the read that goes through it. */
  const read = (machineId: string, projectIds: readonly string[]): Promise<void> => {
    if (projectIds.length === 0) return running.get(machineId) ?? Promise.resolve();
    const queue = queued.get(machineId) ?? new Set<string>();
    queued.set(machineId, queue);
    for (const id of projectIds) {
      queue.add(id);
      reading.add(key(machineId, id));
    }
    let going = running.get(machineId);
    if (!going) {
      going = (async () => {
        try {
          for (let next = queue.values().next(); !next.done; next = queue.values().next()) {
            // What a read is sent is worked out from the whole project: after whoever asked has been answered.
            await setImmediate();
            queue.delete(next.value);
            const stored = await readOne(machineId, next.value);
            // Queued again while it was being read: the next one ends it.
            if (!queue.has(next.value)) ended(key(machineId, next.value), stored);
          }
        } finally {
          queued.delete(machineId);
          running.delete(machineId);
        }
      })();
      running.set(machineId, going);
    }
    return going;
  };

  const machines = () => deps.fleet.list().machines;

  const tick = () => {
    for (const m of machines()) {
      if (!readable(m)) {
        // Read again when it comes back.
        seen.delete(m.id);
        continue;
      }
      void read(
        m.id,
        projectsOn(m.id).filter((p) => due(m.id, p, ACTIVITY_READ_INTERVAL_MS)),
      );
    }
  };

  return {
    connected(machineId) {
      // First: this is asked at each check of a machine, and nearly always it has been read.
      if (seen.has(machineId)) return;
      const machine = deps.fleet.machine(machineId);
      if (!machine || !readable(machine)) return;
      seen.add(machineId);
      void read(machineId, projectsOn(machineId));
    },

    freshen(projectIds) {
      const asked = projectIds ? new Set(projectIds) : null;
      let waiting = false;
      for (const m of machines().filter(readable)) {
        const projects = projectsOn(m.id).filter((p) => !asked || asked.has(p));
        void read(
          m.id,
          projects.filter((p) => due(m.id, p, ACTIVITY_STALE_MS)),
        );
        // One already under way brings something new too, whoever asked for it.
        for (const pair of projects.map((p) => key(m.id, p))) {
          if (!reading.has(pair)) continue;
          awaited.add(pair);
          waiting = true;
        }
      }
      if (waiting && !tellTimer) {
        // A machine that doesn't answer holds up its own numbers only.
        tellTimer = setInterval(() => untold && tellStats(), STATS_TELL_MS);
        tellTimer.unref?.();
      }
      return waiting;
    },

    start() {
      if (timer) return;
      const tracked = () => track("activity reports", tick);
      timer = setInterval(tracked, TICK_MS);
      timer.unref?.();
      tracked();
    },

    stop() {
      if (timer) clearInterval(timer);
      if (tellTimer) clearInterval(tellTimer);
      timer = null;
      tellTimer = null;
    },

    async idle() {
      while (running.size > 0) await Promise.all(running.values());
    },
  };
}
