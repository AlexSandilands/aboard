import {
  ACTIVITY_READ_INTERVAL_MS,
  ACTIVITY_READ_OPERATION,
  ACTIVITY_STALE_MS,
  ActivityReport,
  type Machine,
} from "@repo/contracts";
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
/** The longest Stats waits for the reads it asked for before it answers with what is stored. */
export const STATS_WAIT_MS = 10_000;

export interface ActivityReports {
  /** A pass of the machine's link found it connected: once per time it comes up, every project there is read. */
  connected(machineId: string): void;
  /**
   * Stats is opening: reads each machine's activity in these projects (all with none) whose last read is older than
   * 15 minutes, and resolves once they are stored or after `waitMs`, whichever comes first.
   */
  freshen(projectIds: readonly string[] | null, waitMs?: number): Promise<void>;
  start(): void;
  stop(): void;
  /** Settles once every read going has ended; for tests. */
  idle(): Promise<void>;
}

export function createActivityReports(deps: {
  services: () => Services;
  fleet: Pick<FleetIntegration, "list" | "can" | "checkouts">;
  work: Pick<RemoteWork, "taskless">;
  log?: Logger;
  now?: () => number;
}): ActivityReports {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;
  /** Per machine: the projects still to read, and the read going through them. */
  const queued = new Map<string, Set<string>>();
  const running = new Map<string, Promise<void>>();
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

  /** Not read for `olderThanMs`, and not failed lately. */
  const due = (machineId: string, projectId: string, olderThanMs: number): boolean => {
    const failed = failedAt.get(key(machineId, projectId));
    if (failed !== undefined && now() - failed < FAILED_WAIT_MS) return false;
    const stored = deps.services().activity.lastStored(machineId, projectId);
    return stored === null || now() - Date.parse(stored) >= olderThanMs;
  };

  const readOne = async (machineId: string, projectId: string): Promise<void> => {
    const s = deps.services();
    try {
      const asked = s.activity.readArgs(machineId, projectId);
      const raw = await deps.work.taskless(
        machineId,
        { scope: "project", projectId, ...folderTarget(s.projects.get(projectId), machineId) },
        ACTIVITY_READ_OPERATION,
        asked,
      );
      s.activity.store(machineId, projectId, ActivityReport.parse(raw), asked);
      failedAt.delete(key(machineId, projectId));
    } catch (error) {
      failedAt.set(key(machineId, projectId), now());
      let where = projectId;
      try {
        where = `${s.projects.get(projectId).title} on ${s.fleet.get(machineId).name}`;
      } catch {
        // Gone meanwhile: the ids say enough.
      }
      log.warn(`[activity] couldn't read ${where}: ${messageOf(error)}`);
    }
  };

  /** Adds the projects to the machine's queue, and answers the read that goes through it. */
  const read = (machineId: string, projectIds: readonly string[]): Promise<void> => {
    if (projectIds.length === 0) return running.get(machineId) ?? Promise.resolve();
    const queue = queued.get(machineId) ?? new Set<string>();
    queued.set(machineId, queue);
    for (const id of projectIds) queue.add(id);
    let going = running.get(machineId);
    if (!going) {
      going = (async () => {
        try {
          for (let next = queue.values().next(); !next.done; next = queue.values().next()) {
            queue.delete(next.value);
            await readOne(machineId, next.value);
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
      const machine = machines().find((m) => m.id === machineId);
      if (!machine || !readable(machine) || seen.has(machineId)) return;
      seen.add(machineId);
      void read(machineId, projectsOn(machineId));
    },

    async freshen(projectIds, waitMs = STATS_WAIT_MS) {
      const asked = projectIds ? new Set(projectIds) : null;
      const reads = machines()
        .filter(readable)
        .map((m) =>
          read(
            m.id,
            projectsOn(m.id).filter((p) => (!asked || asked.has(p)) && due(m.id, p, ACTIVITY_STALE_MS)),
          ),
        );
      if (reads.length === 0) return;
      let timeout: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(reads),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, waitMs);
          timeout.unref?.();
        }),
      ]);
      clearTimeout(timeout);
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
      timer = null;
    },

    async idle() {
      while (running.size > 0) await Promise.all(running.values());
    },
  };
}
