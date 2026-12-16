import { createHash } from "node:crypto";
import {
  FLEET_SAIL_PATH,
  MachineSailAck,
  type SailMachine,
  type SailWork,
  type CopiedProject,
  type MachineSailConfig,
} from "@repo/contracts";
import { startOfDay } from "../../sail/limits.ts";
import type { EventBus } from "../../bus.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../backup.ts";
import { logInfo, messageOf, type Logger } from "../util.ts";
import { folderFor, repositoryOf } from "./repositoryOf.ts";
import type { FleetIntegration } from "./index.ts";

// A board's side of Sail on a connected machine (docs/features/fleet.md#sail-on-the-machine):
// what the board's Sail is goes to every machine that runs its own, whenever it changes, so the machine runs
// the same automations by the same switches while the board is off. The machine answers with what it took.

/** Changes come in bursts (a run publishes several); one send after the burst is enough. */
const PUSH_DEBOUNCE_MS = 500;

export interface SailSync {
  /** Sends a machine the board's Sail, unless it already has it. Throws when the machine can't be reached. */
  sync(machineId: string): Promise<void>;
  /**
   * Takes the machine's word for what it has (with each read of its log): after the board restarted, or the machine's
   * database was replaced, that is what counts, not what the board last sent.
   */
  observe(machineId: string, held: { revision: string | null; paused: boolean } | undefined): void;
  /**
   * The machine's log has been read to its end, in the answer that said which config it has: the work without a task
   * that config leaves out is free for the machine it runs on now (ADR 0032).
   */
  settled(machineId: string, held: { revision: string | null } | undefined): void;
  /** What each connected machine has of the board's Sail, its limits and its runs, for the settings page. */
  machines(): SailMachine[];
  /** Sends every machine what changed, soon; on Sail's own changes. */
  start(): void;
  stop(): void;
}

export function createSailSync(deps: {
  services: () => Services;
  fleet: Pick<FleetIntegration, "request" | "can" | "list">;
  bus: EventBus;
  runGit: RunGit;
  log?: Logger;
}): SailSync {
  const log = deps.log ?? console;
  const services = () => deps.services();
  /** Per machine, the revision of what it should have now, as last worked out. */
  const latest = new Map<string, string>();
  /** Per machine, what it last took: the revision, and whether Pause Sail was on in it. */
  const taken = new Map<string, { revision: string; paused: boolean }>();
  /** Per machine, the work in the config of `latest`. */
  const given = new Map<string, readonly SailWork[]>();
  /** Machines being sent to now, so a burst of changes sends each once. */
  const sending = new Map<string, Promise<void>>();
  let again = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  let unsubscribe: (() => void) | null = null;

  /**
   * The projects a pinned automation runs in, as the machine clones them: by repository, or a folder on that very
   * machine (cortex.md#projects-by-machine-and-folder).
   */
  const projectsFor = async (projectIds: readonly string[], machineId: string): Promise<CopiedProject[]> => {
    const out: CopiedProject[] = [];
    for (const id of projectIds) {
      const project = services().projects.get(id);
      const found = await repositoryOf(project, deps.runGit);
      const { folder } = folderFor(project, machineId);
      // Only a project with a repository can be cloned there, and a folder is only on its own machine.
      if (found) out.push({ id, title: project.title, ...found });
      else if (folder) out.push({ id, title: project.title, remote: null, remoteUrl: null, folder });
    }
    return out;
  };

  const configFor = async (machineId: string): Promise<MachineSailConfig> => {
    const { pinnedProjects, ...rest } = services().sail.machineConfig(machineId, {
      projectWork: deps.fleet.can(machineId, "projectWork") === true,
    });
    const body = { ...rest, projects: await projectsFor(pinnedProjects, machineId) };
    // What is sent names itself: the same Sail gives the same revision, so an unchanged one isn't sent again.
    const revision = createHash("sha256").update(JSON.stringify(body)).digest("base64url").slice(0, 16);
    return { revision, ...body };
  };

  const send = async (machineId: string): Promise<void> => {
    // A runner from before Sail ran there takes none: the board keeps doing its tasks' Sail itself.
    if (deps.fleet.can(machineId, "sail") === false) return;
    const config = await configFor(machineId);
    latest.set(machineId, config.revision);
    given.set(machineId, config.work ?? []);
    if (taken.get(machineId)?.revision === config.revision) return;
    const res = await deps.fleet.request(machineId, FLEET_SAIL_PATH, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(config),
    });
    if (!res.ok) throw new Error(`${services().fleet.get(machineId).name} didn't take Sail's settings (${res.status})`);
    const ack = MachineSailAck.parse(await res.json());
    taken.set(machineId, { revision: ack.revision, paused: config.paused });
    logInfo(
      log,
      "fleet",
      `sent ${services().fleet.get(machineId).name} Sail's settings (revision ${config.revision}${config.paused ? ", paused" : ""}, ${config.projects.length} pinned project${config.projects.length === 1 ? "" : "s"})`,
    );
    // The settings page shows whether it arrived.
    services().sail.touch();
  };

  const sync = (machineId: string): Promise<void> => {
    const going = sending.get(machineId);
    if (going) return going.catch(() => {}).then(() => sync(machineId));
    const next = send(machineId).finally(() => sending.delete(machineId));
    sending.set(machineId, next);
    return next;
  };

  const pushSoon = () => {
    for (const m of services().fleet.list()) again.add(m.id);
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      const ids = again;
      again = new Set();
      for (const id of ids) {
        // Not reachable now: the next round of its log sends it.
        sync(id).catch((error: unknown) => {
          // Stopped meanwhile: the database may be closed, and nobody is left to tell.
          if (!unsubscribe) return;
          if (deps.fleet.list().machines.find((m) => m.id === id)?.connection === "connected") {
            log.warn(`[fleet] couldn't send Sail's settings: ${messageOf(error)}`);
          }
        });
      }
    }, PUSH_DEBOUNCE_MS);
    timer.unref();
  };

  return {
    sync,

    observe(machineId, held) {
      if (!held) return;
      const had = taken.get(machineId);
      if (held.revision === null) {
        if (had) logInfo(log, "fleet", `${services().fleet.get(machineId).name} says it has no Sail settings`);
        taken.delete(machineId);
      } else if (had?.revision !== held.revision || had.paused !== held.paused) {
        taken.set(machineId, { revision: held.revision, paused: held.paused });
      } else return;
      // The settings page says whether it arrived.
      services().sail.touch();
    },

    settled(machineId, held) {
      const work = given.get(machineId);
      // Another config than the last one worked out: what it has isn't known, so it may still have any of it.
      if (!held?.revision || !work || held.revision !== latest.get(machineId)) return;
      const freed = services().workPlaces.release(machineId, work);
      if (freed.length === 0) return;
      const name = services().fleet.get(machineId).name;
      logInfo(log, "fleet", `${name} let go of ${freed.length} automation${freed.length === 1 ? "" : "s"} in projects`);
    },

    machines() {
      const s = services();
      const paused = s.sail.status().paused;
      const agents = s.sail
        .automations()
        .filter((a) => a.needsAgent)
        .map((a) => a.key);
      const today = startOfDay(new Date());
      const views = new Map(deps.fleet.list().machines.map((m) => [m.id, m]));
      return s.fleet.list().map((machine): SailMachine => {
        const { limits, own } = s.sail.machineLimits(machine.id);
        const usage = s.sail.usage(agents, today, machine.id);
        const had = taken.get(machine.id);
        const runsSail = deps.fleet.can(machine.id, "sail");
        return {
          id: machine.id,
          name: machine.name,
          connection: views.get(machine.id)?.connection ?? "connecting",
          runsSail,
          limits,
          ownLimits: own,
          // Unknown until worked out once (the next round of its log does): not synced until then.
          synced: had !== undefined && latest.get(machine.id) === had.revision,
          pauseDelivered: had ? had.paused === paused : null,
          activeRuns: usage.active,
          runsToday: usage.started,
        };
      });
    },

    start() {
      if (unsubscribe) return;
      unsubscribe = deps.bus.subscribe((event) => {
        if (event.type === "sail.changed" || event.type === "fleet.changed") pushSoon();
      });
      pushSoon();
    },

    stop() {
      unsubscribe?.();
      unsubscribe = null;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
