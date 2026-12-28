import {
  SAIL_ORCHESTRATE,
  customAutomationId,
  isPickedByBoard,
  listAllows,
  machineListOf,
  resolveWorkPlace,
  type ResolvedWorkPlace,
  type SailWork,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { WorkOnMachine } from "../../db/repos/sailWork.ts";
import type { Core } from "../core.ts";
import { machineChoice } from "../projects.ts";

// Where a cloud server's work without a task runs (ADRs 0032, 0044, docs/features/cortex.md#work-without-a-task): the
// machine chosen for an automation, else the project's Runs on, either of which may be Any machine or a list of machines
// (ADR 0054). The server decides every run itself; fleet/cortex/workWait.ts picks the machine for one on either.
//
// Before ADR 0044 a machine's own Sail ran some of it, given out in `sail_work`. Nothing is given out any more: what a
// machine still had drains once it has said it let go (`release`), and until then the server leaves it alone (`ownerOf`).

export interface WorkPlace extends ResolvedWorkPlace {
  /** The named machine's name; null without one. */
  machineName: string | null;
  /** What was picked for this automation, whatever it resolves to (`any` and a list too); null without. */
  picked: string | null;
  /** The project's folder is on the named machine, which the automation's own list leaves out: nothing goes there. */
  leftOut?: boolean;
}

export interface WorkPlacesService {
  /** Where the automation's work without a task runs in the project. Throws NOT_FOUND for a project that is gone. */
  placeOf(automation: string, projectId: string): WorkPlace;
  /** Picks the machine Orchestrate runs on in a project, Any machine or a list; null follows the project's Runs on. */
  setOrchestrateMachine(projectId: string, machineId: string | null): WorkPlace;
  /** The machine that may still be acting on the work by itself, from before ADR 0044; null when none may. */
  ownerOf(automation: string, projectId: string): string | null;
  /** Everything a machine may still be acting on by itself; its config tells it it has none of it. */
  ownedBy(machineId: string): SailWork[];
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
    // A folder on a machine is worked on there, whichever machine is picked for the automation as a whole (Any machine
    // too), but not where a list leaves that machine out; nowhere once the machine is removed.
    if (project.onMachine) {
      const { machineId } = project.onMachine;
      const known = names.has(machineId);
      return {
        machineId: known ? machineId : null,
        any: false,
        source: known ? "project" : null,
        picked,
        machineName: known ? names.get(machineId)! : null,
        ...(known && !listAllows(machineListOf(picked), machineId) ? { leftOut: true } : {}),
      };
    }
    const resolved = resolveWorkPlace(picked, project.runOn, (id) => names.has(id));
    // Without an address no machine can clone it: no choice holds, Any machine included.
    if (project.repository === null) return { machineId: null, any: false, source: null, picked, machineName: null };
    return { ...resolved, picked, machineName: resolved.machineId ? names.get(resolved.machineId)! : null };
  };

  return {
    placeOf,

    setOrchestrateMachine(projectId, machineId) {
      if (!repos.projects.get(projectId)) throw new AppError("NOT_FOUND", `Project ${projectId} not found`);
      if (machineId !== null && !isPickedByBoard(machineId) && !repos.fleet.get(machineId)) {
        throw new AppError("VALIDATION", `No machine ${machineId} is connected`);
      }
      // One the project isn't set up on is no reason to refuse it, as with a machine picked by itself: its looks wait.
      const picked = machineListOf(machineId) ? machineChoice(repos, machineId) : machineId;
      core.write((fx) => {
        repos.sailWork.setPick(SAIL_ORCHESTRATE, projectId, picked);
        fx.sail();
      });
      return placeOf(SAIL_ORCHESTRATE, projectId);
    },

    ownerOf: (automation, projectId) => repos.sailWork.owner(automation, projectId),

    ownedBy: (machineId) =>
      repos.sailWork.ownedBy(machineId).map(({ automation, projectId }) => ({ automation, projectId })),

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
        // The server's own Sail takes it on from the next pass.
        fx.sail();
      });
      return free.map(({ automation, projectId }) => ({ automation, projectId }));
    },
  };
}
