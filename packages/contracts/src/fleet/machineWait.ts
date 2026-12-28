import { machineT3Unavailable, type Machine } from "./fleet.ts";
import { noProviderWorks } from "./machineReadiness.ts";
import type { ProviderId } from "../providers/providers.ts";
import { isNamedTarget, type TaskTarget } from "../delivery.ts";

// Why a machine can't take a task now (docs/features/fleet.md#waiting-for-a-machine). On a cloud server a task set to
// run on a machine runs there and nowhere else, so Sail, the board and the MCP tools all ask this one question before a
// start. How busy the machine is isn't asked: it starts the task itself, once it has room.

/**
 * `not-taking-work`: Takes new work is No for it. `offline`: not connected. `update`: too old. `not-set-up`: no folder for the project. `signed-out`: no agent works
 * there. `t3`: T3 Code, the only provider in use, can't start threads there. `no-provider`: the board uses none, so no
 * machine can start anything. `updating`: its server waits to restart, for an update of Cortex or to be handed over (ADRs 0057, 0058).
 */
export type MachineWaitReason =
  | "not-taking-work"
  | "offline"
  | "update"
  | "not-set-up"
  | "signed-out"
  | "t3"
  | "no-provider"
  | "updating";

export interface MachineWait {
  reason: MachineWaitReason;
  /** The sentence that says so, with the machine's name and no full stop. */
  detail: string;
}

export type WaitMachine = Pick<
  Machine,
  "name" | "connection" | "logins" | "t3" | "readiness" | "runsSail" | "projectsSetUp"
> &
  Partial<Pick<Machine, "takesWork" | "id" | "knowsTargetBranches" | "heldForUpdate">>;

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

/** Why a machine from before target branches gets no work on a task that has one: it would start it from the default. */
export const needsUpdateForTarget = (name: string, branch: string | null): string =>
  `${name} needs an update first: it doesn't know target branches, so it could start work for ${branch} from the wrong branch`;

/**
 * Why a machine starts nothing for now: Cortex, whose process it is in, waits to update itself (ADR 0057), or the app
 * there waits to hand it over to the background service or back (ADR 0058). Both start its server again.
 */
export const heldForUpdateReason = (name: string): string =>
  `${name} starts nothing new until its server has restarted, which waits for the work there to end`;

/**
 * Why `machine` can't start a task now, or null when it can. With `project`, also whether that project has a folder
 * there. With `target`, the target branch of the task it is for, also whether it would start from that branch. What the
 * machine hasn't said yet stops nothing: the hand-over asks it.
 */
export function machineWait(
  machine: WaitMachine,
  project: WaitProject | null,
  providersInUse?: readonly ProviderId[],
  target?: TaskTarget | null,
): MachineWait | null {
  const { name } = machine;
  if (machine.takesWork === "no") {
    return {
      reason: "not-taking-work",
      detail: `${name} doesn't take new work; change Takes new work under Settings → Cortex`,
    };
  }
  if (machine.connection === "needs-update" || (machine.connection === "connected" && machine.runsSail === false)) {
    return { reason: "update", detail: `${name} needs an update first` };
  }
  if (machine.connection === "revoked") {
    return { reason: "offline", detail: `${name}'s credential was revoked; add it again from Add machine` };
  }
  if (machine.connection !== "connected") return { reason: "offline", detail: `${name} is offline` };
  if (target && isNamedTarget(target) && machine.knowsTargetBranches === false) {
    return { reason: "update", detail: needsUpdateForTarget(name, target.branch) };
  }
  // A project keyed by a folder on a machine is set up there, by its runner, and nowhere else.
  if (project?.onMachine && machine.id !== undefined && machine.id !== project.onMachine.machineId) {
    return { reason: "not-set-up", detail: otherMachinesFolder(project.title) };
  }
  // A project with no repository has nothing to check out, so it needs no folder.
  if (project?.repository && machine.projectsSetUp && !machine.projectsSetUp.includes(project.id)) {
    return { reason: "not-set-up", detail: `${project.title} isn't set up on ${name}` };
  }
  // Before what only an agent needs: work without one leaves those reasons out, and must still wait for the update.
  if (machine.heldForUpdate) return { reason: "updating", detail: heldForUpdateReason(name) };
  // Every run would fail on it: the machine goes by the board's providers, not by what is installed there.
  if (providersInUse?.length === 0) {
    return { reason: "no-provider", detail: "No provider is switched on in Settings → Providers" };
  }
  if (noProviderWorks(machine, providersInUse)) {
    // With T3 Code alone in use there is no login to fix: what stops its threads is the reason.
    const t3 = providersInUse?.every((id) => id === "t3-code") ? machineT3Unavailable(name, machine.t3) : null;
    if (t3) return { reason: "t3", detail: t3 };
    return { reason: "signed-out", detail: `No agent is signed in on ${name}` };
  }
  return null;
}
