import {
  evaluateCheck,
  PROJECT_CHECKS_INTERVAL_MS,
  PROJECT_CHECKS_OPERATION,
  ProjectChecksResult,
  heldForUpdateReason,
  listedChecklist,
  runnableChecks,
  sameCheck,
  type Machine,
  type MachineProjectChecks,
  type ObservedCheck,
  type Project,
  type ProjectCheckRow,
  type ProjectChecklistView,
} from "@repo/contracts";
import type { EventBus } from "../../bus.ts";
import type { Services } from "../../services/types.ts";
import type { ChecklistGenerator } from "../../integrations/projectChecklist.ts";
import { messageOf, type Logger } from "../../integrations/util.ts";
import type { FleetIntegration } from "./index.ts";
import type { RemoteWork } from "./remoteWork.ts";
import { folderTarget } from "../shared/repositoryOf.ts";
import { track } from "../../integrations/loopMonitor.ts";

// The board's side of each project's checklist (docs/features/fleet.md#a-projects-checklist): it runs the
// accepted checks on every machine the project is set up on (every 10 minutes, and on demand), as the task-less
// `project.checks` job, keeps what each run showed in memory, and judges it against the checklist as it is now. Each run
// also says what stack the machine's checkout has, which tells when the checklist may be out of date.

/** How often the schedule looks for checks that are due. */
const TICK_MS = 60_000;

export interface ProjectChecks {
  /** The project's checklist, how its agent run stands, and each machine's last results. */
  view(projectId: string): ProjectChecklistView;
  /** The project's checks on one machine; null while there is nothing to show (off, empty, not set up there). */
  forMachine(machineId: string, projectId: string): MachineProjectChecks | null;
  /** Has an agent read the repository again on a machine with its checkout (Propose). Throws when none can. */
  generate(projectId: string): void;
  /**
   * Runs the project's checks now on each machine it is set up on, or only on `machineId`. Says for each whether they
   * run there: `why` not, or null. None when it has no checks to run.
   */
  runNow(projectId: string, machineId?: string): Array<{ machineId: string; name: string; why: string | null }>;
  /** Runs every project's checks now on one machine (its card's Check now). */
  runOn(machineId: string): void;
  /**
   * The project's folder on a machine was just set: an agent proposes a checklist the first time a project is set up
   * anywhere, and the checks run there at once.
   */
  checkoutSet(machineId: string, projectId: string): void;
  start(): void;
  stop(): void;
  /** Settles once every run going has ended; for tests. */
  idle(): Promise<void>;
}

interface Ran {
  program: string;
  args: string[];
  observed: ObservedCheck;
}

interface Entry {
  checkedAt: string | null;
  /** When a run was last started, done or not, so a failing machine isn't asked every tick. */
  triedAt: number;
  ran: Map<string, Ran>;
  /** The stack in the checkout there as the last run found it (stackFingerprint); null before one did. */
  fingerprint: string | null;
  error: string | null;
  running: Promise<void> | null;
  /** Asked for again while running (a save, Check now): the run sent what was accepted then, so another follows. */
  again: boolean;
}

export function createProjectChecks(deps: {
  services: () => Services;
  fleet: Pick<FleetIntegration, "list" | "can" | "checkouts" | "clonesProjects">;
  work: Pick<RemoteWork, "taskless">;
  generator: ChecklistGenerator;
  bus: EventBus;
  log?: Logger;
  now?: () => number;
}): ProjectChecks {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const key = (machineId: string, projectId: string) => `${machineId}\0${projectId}`;
  // They are shown, and no more: nothing Sail does waits for one, and each project's run again every few minutes.
  const changed = () => deps.bus.publish({ type: "fleet.changed", onlyShown: true });
  let timer: NodeJS.Timeout | null = null;

  const entryOf = (machineId: string, projectId: string): Entry => {
    const k = key(machineId, projectId);
    let entry = entries.get(k);
    if (!entry) {
      entry = {
        checkedAt: null,
        triedAt: 0,
        ran: new Map(),
        fingerprint: null,
        error: null,
        running: null,
        again: false,
      };
      entries.set(k, entry);
    }
    return entry;
  };

  /**
   * Whether the project has a folder on the machine: a checkout it reported ready, or the folder a project with no
   * repository is keyed by there, which the machine adopts with the first job that carries it (`folderTarget`).
   */
  const hasFolderOn = (machineId: string, project: Project) =>
    project.onMachine?.machineId === machineId ||
    deps.fleet.checkouts(machineId)?.some((c) => c.projectId === project.id && c.state === "ready") === true;

  /** Machines the project's folder is set up on, as each last reported; a board's own runner has none to check. */
  const setUpOn = (project: Project) =>
    deps.fleet.list().machines.filter((m) => !deps.fleet.clonesProjects(m.id) && hasFolderOn(m.id, project));

  /** Why a run can't reach the machine now; null when it can. */
  const outOfReach = (m: Pick<Machine, "id" | "connection">): string | null =>
    m.connection !== "connected"
      ? "it isn't connected"
      : deps.fleet.can(m.id, "tasklessJobs") === false
        ? "its runner is too old to run them: update it"
        : null;

  /** Of those, the ones a run can reach now. */
  const reachable = (project: Project) => setUpOn(project).filter((m) => outOfReach(m) === null);

  /**
   * Why the machine would refuse a run that is sent now (`taskless`); null when it takes one. Unlike `outOfReach`, what
   * it hasn't said yet counts: it can be asked, but nothing has started there.
   */
  const refuses = (m: Pick<Machine, "id" | "name" | "connection">): string | null =>
    outOfReach(m) ??
    (held(m.id)
      ? heldForUpdateReason(m.name)
      : deps.fleet.can(m.id, "tasklessJobs") === null
        ? "it hasn't said yet what it can do: try again in a moment"
        : null);

  /** One that starts nothing until its server has restarted: a run nobody asked for waits, rather than fail there. */
  const held = (machineId: string) => deps.services().fleet.heldForUpdate(machineId);

  const couldNotRun = (machineName: string, why: string): string =>
    `Couldn't run the checks on ${machineName}: ${why.replace(/[.\s]+$/, "")}.`;

  const run = (machineId: string, project: Project): Promise<void> => {
    const entry = entryOf(machineId, project.id);
    if (entry.running) {
      entry.again = true;
      return entry.running;
    }
    const checks = runnableChecks(project.checklist);
    if (checks.length === 0) return Promise.resolve();
    entry.triedAt = now();
    const sent = checks.map((c) => ({ id: c.id, program: c.program, args: c.args }));
    entry.running = (async () => {
      // Read inside: a machine removed while a run waited to go again is no reason to throw where nobody catches.
      let machineName = machineId;
      try {
        machineName = deps.services().fleet.get(machineId).name;
        const raw = await deps.work.taskless(
          machineId,
          { scope: "project", projectId: project.id, ...folderTarget(project, machineId) },
          PROJECT_CHECKS_OPERATION,
          { checks: sent },
        );
        const result = ProjectChecksResult.parse(raw);
        const observed = new Map(result.results.map((r) => [r.id, r]));
        entry.ran = new Map(
          sent.flatMap((c) => {
            const o = observed.get(c.id);
            return o ? [[c.id, { program: c.program, args: c.args, observed: o }] as const] : [];
          }),
        );
        entry.fingerprint = result.fingerprint;
        entry.checkedAt = new Date(now()).toISOString();
        entry.error = null;
      } catch (error) {
        entry.error = couldNotRun(machineName, messageOf(error));
        log.warn(`[checklist] ${project.title} on ${machineName}: ${entry.error}`);
      } finally {
        entry.running = null;
        changed();
      }
      if (entry.again) {
        entry.again = false;
        // The checklist as it is now: the one this run was sent may have changed since (or the project gone, or the
        // board closed, which ends the run quietly too: nobody waits on it to catch).
        let current: Project | undefined;
        try {
          const { projects } = deps.services();
          if (!held(machineId)) current = projects.list().find((p) => p.id === project.id);
        } catch (error) {
          log.warn(`[checklist] ${project.title}: didn't run the checks again: ${messageOf(error)}`);
        }
        if (current) await run(machineId, current);
      }
    })();
    changed();
    return entry.running;
  };

  const rowsOf = (project: Project, machineId: string, machineName: string): ProjectCheckRow[] => {
    const entry = entries.get(key(machineId, project.id));
    return runnableChecks(project.checklist).map((check) => {
      const ran = entry?.ran.get(check.id);
      // Edited since it last ran there: what it showed then says nothing of the check as it is now.
      const verdict =
        ran && sameCheck(ran, check)
          ? evaluateCheck(check, ran.observed, machineName)
          : { state: "unknown" as const, detail: entry?.running ? "Checking…" : "Not checked yet." };
      return {
        id: check.id,
        label: check.label,
        command: [check.program, ...check.args].join(" "),
        state: verdict.state,
        detail: verdict.detail,
        fix: verdict.state === "ok" ? null : check.fix,
      };
    });
  };

  const checksOn = (project: Project, machineId: string, machineName: string): MachineProjectChecks => {
    const entry = entries.get(key(machineId, project.id));
    return {
      rows: rowsOf(project, machineId, machineName),
      checkedAt: entry?.checkedAt ?? null,
      running: Boolean(entry?.running),
      error: entry?.error ?? null,
    };
  };

  /**
   * The stack a machine's checkout reported differs from the one the checklist was proposed from. The machine the agent
   * read wins while it has reported since; else any machine the project is set up on, so a checkout on another branch
   * reads as a change too. A run from before the proposal says nothing of the list as it is now.
   */
  const staleOf = (project: Project): boolean => {
    const list = project.checklist;
    if (!list?.fingerprint) return false;
    const since = list.generatedAt ? Date.parse(list.generatedAt) : 0;
    const seen = setUpOn(project).flatMap((m) => {
      const entry = entries.get(key(m.id, project.id));
      return entry?.fingerprint && entry.checkedAt && Date.parse(entry.checkedAt) >= since
        ? [{ machineId: m.id, fingerprint: entry.fingerprint }]
        : [];
    });
    const proposer = seen.find((s) => s.machineId === list.proposedOn?.machineId);
    return (proposer ? [proposer] : seen).some((s) => s.fingerprint !== list.fingerprint);
  };

  const tick = () => {
    const at = now();
    for (const project of deps.services().projects.list()) {
      if (runnableChecks(project.checklist).length === 0) continue;
      for (const machine of reachable(project)) {
        if (held(machine.id)) continue;
        const entry = entries.get(key(machine.id, project.id));
        if (entry?.running || (entry && at - entry.triedAt < PROJECT_CHECKS_INTERVAL_MS)) continue;
        void run(machine.id, project);
      }
    }
  };

  return {
    view(projectId) {
      const project = deps.services().projects.get(projectId);
      const runs = runnableChecks(project.checklist).length > 0;
      return {
        projectId,
        checklist: project.checklist ?? null,
        generation: deps.generator.state(projectId),
        stale: staleOf(project),
        machines: runs
          ? setUpOn(project).map((m) => ({ machineId: m.id, name: m.name, checks: checksOn(project, m.id, m.name) }))
          : [],
      };
    },

    forMachine(machineId, projectId) {
      const project = deps.services().projects.get(projectId);
      if (runnableChecks(project.checklist).length === 0) return null;
      if (!hasFolderOn(machineId, project)) return null;
      return checksOn(project, machineId, deps.services().fleet.get(machineId).name);
    },

    generate(projectId) {
      deps.generator.start(projectId);
    },

    runNow(projectId, machineId) {
      const project = deps.services().projects.get(projectId);
      if (runnableChecks(project.checklist).length === 0) return [];
      return setUpOn(project)
        .filter((m) => !machineId || m.id === machineId)
        .map((m) => {
          const why = refuses(m);
          if (why === null) void run(m.id, project);
          else if (outOfReach(m) === null) {
            // Asked for, so the machine's row says why nothing came of it.
            entryOf(m.id, project.id).error = couldNotRun(m.name, why);
            changed();
          }
          return { machineId: m.id, name: m.name, why };
        });
    },

    runOn(machineId) {
      for (const project of deps.services().projects.list()) {
        if (runnableChecks(project.checklist).length === 0) continue;
        if (reachable(project).some((m) => m.id === machineId)) void run(machineId, project);
      }
    },

    checkoutSet(machineId, projectId) {
      const project = deps.services().projects.get(projectId);
      // The generator runs one proposal per project at a time: a second folder set meanwhile sends none. A checklist
      // that holds only a verify run is none yet.
      if (!listedChecklist(project.checklist) && deps.generator.state(projectId).state !== "running") {
        try {
          deps.generator.start(projectId, machineId);
        } catch (error) {
          log.warn(`[checklist] ${project.title}: ${messageOf(error)}`);
        }
      }
      if (!held(machineId) && reachable(project).some((m) => m.id === machineId)) void run(machineId, project);
    },

    start() {
      if (timer) return;
      const tracked = () => track("project checks", tick);
      timer = setInterval(tracked, TICK_MS);
      timer.unref?.();
      tracked();
    },

    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },

    async idle() {
      await Promise.all([...entries.values()].flatMap((e) => (e.running ? [e.running] : [])));
    },
  };
}
