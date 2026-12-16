import {
  SAIL_ORCHESTRATE,
  customAutomationId,
  resolveWorkPlace,
  type ResolvedWorkPlace,
  type RunMachine,
  type SailWork,
} from "@repo/contracts";
import { AppError } from "../errors.ts";
import type { WorkOnMachine } from "../db/repos/sailWork.ts";
import type { Core } from "./core.ts";

// Where a cloud server's work without a task runs, and which machine may be acting on it (ADR 0032,
// docs/features/cortex.md#work-without-a-task). Each piece of it, an automation in a project, is given to one machine at
// a time: the row is written before the machine is told, and goes only once the machine has said it let go.

export interface WorkPlace extends ResolvedWorkPlace {
  /** The machine's name; null without a machine. */
  machineName: string | null;
  /** The machine picked for this automation, whatever it resolves to; null without. */
  picked: string | null;
}

export interface WorkPlacesService {
  /** Where the automation's work without a task runs in the project. Throws NOT_FOUND for a project that is gone. */
  placeOf(automation: string, projectId: string): WorkPlace;
  /**
   * The machine work on a task that none holds goes to: its Run on, else the one it ran on, else its project's. Null
   * without one.
   */
  machineForTask(taskId: string): RunMachine | null;
  /** Picks the machine Orchestrate runs on in a project; null follows the project's Runs on. */
  setOrchestrateMachine(projectId: string, machineId: string | null): WorkPlace;
  /** The machine that may be acting on the work; null when none may. */
  ownerOf(automation: string, projectId: string): string | null;
  /**
   * What of `wanted` the machine is to be told is its own, taking the pieces no machine has. Those another machine may
   * still act on are left out: they come once it let go (`release`).
   */
  give(machineId: string, wanted: readonly SailWork[]): SailWork[];
  /**
   * The machine has said what it has, and the last of its log has been read: everything of its that isn't in `has` is
   * free, less what it still has a run going for. Says what went.
   */
  release(machineId: string, has: readonly SailWork[]): SailWork[];
}

const keyOf = (work: SailWork): string => `${work.automation}\n${work.projectId}`;

export function createWorkPlacesService(core: Pick<Core, "repos" | "write">): WorkPlacesService {
  const { repos } = core;

  const pickOf = (automation: string, projectId: string): string | null => {
    const customId = customAutomationId(automation);
    if (!customId) return repos.sailWork.pick(automation, projectId);
    const custom = repos.sailCustom.get(customId);
    // One set off by tasks runs where the task does, then where the project does: it has no pick of its own.
    return custom?.trigger.kind === "schedule" ? (custom.machineId ?? null) : null;
  };

  const placeOf: WorkPlacesService["placeOf"] = (automation, projectId) => {
    const project = repos.projects.get(projectId);
    if (!project) throw new AppError("NOT_FOUND", `Project ${projectId} not found`);
    const names = new Map(repos.fleet.all().map((m) => [m.id, m.name]));
    const picked = pickOf(automation, projectId);
    // A folder on a machine is worked on there, whatever is picked for the automation as a whole; nowhere once the
    // machine is removed.
    if (project.onMachine) {
      const { machineId } = project.onMachine;
      const known = names.has(machineId);
      return {
        machineId: known ? machineId : null,
        source: known ? "project" : null,
        picked,
        machineName: known ? names.get(machineId)! : null,
      };
    }
    // Without an address no machine can clone it, whatever is picked for the automation as a whole.
    const resolved = resolveWorkPlace(picked, project.runOn, (id) => project.repository !== null && names.has(id));
    return { ...resolved, picked, machineName: resolved.machineId ? names.get(resolved.machineId)! : null };
  };

  return {
    placeOf,

    machineForTask(taskId) {
      const task = repos.tasks.get(taskId);
      if (!task) throw new AppError("NOT_FOUND", `Task ${taskId} not found`);
      const names = new Map(repos.fleet.all().map((m) => [m.id, m.name]));
      const before = resolveWorkPlace(task.runOn, task.ranOn?.machineId, (id) => names.has(id)).machineId;
      const { machineId } = resolveWorkPlace(before, repos.projects.get(task.projectId)?.runOn, (id) => names.has(id));
      return machineId ? { id: machineId, name: names.get(machineId)! } : null;
    },

    setOrchestrateMachine(projectId, machineId) {
      if (!repos.projects.get(projectId)) throw new AppError("NOT_FOUND", `Project ${projectId} not found`);
      if (machineId !== null && !repos.fleet.get(machineId)) {
        throw new AppError("VALIDATION", `No machine ${machineId} is connected`);
      }
      core.write((fx) => {
        repos.sailWork.setPick(SAIL_ORCHESTRATE, projectId, machineId);
        fx.sail();
      });
      return placeOf(SAIL_ORCHESTRATE, projectId);
    },

    ownerOf: (automation, projectId) => repos.sailWork.owner(automation, projectId),

    give(machineId, wanted) {
      return core.write(() => {
        if (!repos.fleet.get(machineId)) return [];
        return wanted.filter((work) => {
          const owner = repos.sailWork.owner(work.automation, work.projectId);
          if (owner === null) repos.sailWork.give({ ...work, machineId });
          return owner === null || owner === machineId;
        });
      });
    },

    release(machineId, has) {
      const kept = new Set(has.map(keyOf));
      const mine = repos.sailWork.ownedBy(machineId).filter((work) => !kept.has(keyOf(work)));
      if (mine.length === 0) return [];
      // A run it started while the work was its own goes on until it ends, and nobody else acts meanwhile.
      const going = new Set(
        repos.sailRuns
          .withStatus(["queued", "running"])
          .filter((run) => run.machine?.id === machineId && run.taskId === null && run.projectId !== null)
          .map((run) => keyOf({ automation: run.automation, projectId: run.projectId! })),
      );
      const free: WorkOnMachine[] = mine.filter((work) => !going.has(keyOf(work)));
      if (free.length === 0) return [];
      core.write((fx) => {
        for (const work of free) repos.sailWork.release(work);
        // The machine it goes to now is sent it.
        fx.sail();
      });
      return free.map(({ automation, projectId }) => ({ automation, projectId }));
    },
  };
}
