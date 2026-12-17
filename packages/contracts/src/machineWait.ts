import { machineT3Unavailable, type Machine } from "./fleet.ts";
import { noProviderWorks } from "./machineReadiness.ts";
import type { ProviderId } from "./providers.ts";

// Why a machine can't take a task now (docs/features/fleet.md#waiting-for-a-machine). On a cloud server a task set to
// run on a machine runs there and nowhere else, so Sail, the board and the MCP tools all ask this one question before a
// start. How busy the machine is isn't asked: it starts the task itself, once it has room.

/**
 * `not-for-board`: switched off for this board (ADR 0038). `offline`: not connected. `update`: too old. `not-set-up`: no folder for the project. `signed-out`: no agent works
 * there. `t3`: T3 Code, the only provider in use, can't start threads there. `no-provider`: the board uses none, so no
 * machine can start anything.
 */
export type MachineWaitReason =
  | "not-for-board"
  | "offline"
  | "update"
  | "not-set-up"
  | "signed-out"
  | "t3"
  | "no-provider";

export interface MachineWait {
  reason: MachineWaitReason;
  /** The sentence that says so, with the machine's name and no full stop. */
  detail: string;
}

export type WaitMachine = Pick<
  Machine,
  "name" | "connection" | "logins" | "t3" | "readiness" | "runsSail" | "projectsSetUp"
> &
  Partial<Pick<Machine, "worksHere" | "id">>;

/** What machineWait reads of a project. */
export interface WaitProject {
  id: string;
  title: string;
  repository?: string | null;
  onMachine?: { machineId: string } | null;
}

/** Why a machine other than its own can't take work in a project keyed by a machine and a folder there. */
export const otherMachinesFolder = (title: string): string =>
  `${title} is a folder on another machine, so its work runs only there`;

/**
 * Why `machine` can't start a task now, or null when it can. With `project`, also whether that project has a folder
 * there. What the machine hasn't said yet stops nothing: the hand-over asks it.
 */
export function machineWait(
  machine: WaitMachine,
  project: WaitProject | null,
  providersInUse?: readonly ProviderId[],
): MachineWait | null {
  const { name } = machine;
  if (machine.worksHere === false) {
    return {
      reason: "not-for-board",
      detail: `${name} doesn't work for this board; switch it on under Settings → Integrations → Fleet`,
    };
  }
  if (machine.connection === "needs-update" || (machine.connection === "connected" && machine.runsSail === false)) {
    return { reason: "update", detail: `${name} needs an update first` };
  }
  if (machine.connection === "unpaired") {
    return { reason: "offline", detail: `${name} no longer works for this board; connect it again from Add machine` };
  }
  if (machine.connection !== "connected") return { reason: "offline", detail: `${name} is offline` };
  // A project keyed by a folder on a machine is set up there, by its runner, and nowhere else.
  if (project?.onMachine && machine.id !== undefined && machine.id !== project.onMachine.machineId) {
    return { reason: "not-set-up", detail: otherMachinesFolder(project.title) };
  }
  // A project with no repository has nothing to check out, so it needs no folder.
  if (project?.repository && machine.projectsSetUp && !machine.projectsSetUp.includes(project.id)) {
    return { reason: "not-set-up", detail: `${project.title} isn't set up on ${name}` };
  }
  // Every run would fail on it: the machine goes by the board's providers, not by what is installed there.
  if (providersInUse?.length === 0) {
    return { reason: "no-provider", detail: "No provider is switched on in Settings → Agents" };
  }
  if (noProviderWorks(machine, providersInUse)) {
    // With T3 Code alone in use there is no login to fix: what stops its threads is the reason.
    const t3 = providersInUse?.every((id) => id === "t3-code") ? machineT3Unavailable(name, machine.t3) : null;
    if (t3) return { reason: "t3", detail: t3 };
    return { reason: "signed-out", detail: `No agent is signed in on ${name}` };
  }
  return null;
}
