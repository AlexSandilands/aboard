import type { Machine } from "./fleet.ts";
import { machineReadiness } from "./machineReadiness.ts";
import type { ProviderId } from "./providers.ts";

// Why a machine can't take a task now (docs/features/fleet.md#waiting-for-a-machine). On a cloud server a task set to
// run on a machine runs there and nowhere else, so Sail, the board and the MCP tools all ask this one question before a
// start. How busy the machine is isn't asked: it starts the task itself, once it has room.

/** `offline`: not connected. `update`: too old. `not-set-up`: no folder for the project. `signed-out`: no agent.
 * `no-provider`: the board uses none, so no machine can start anything. */
export type MachineWaitReason = "offline" | "update" | "not-set-up" | "signed-out" | "no-provider";

export interface MachineWait {
  reason: MachineWaitReason;
  /** The sentence that says so, with the machine's name and no full stop. */
  detail: string;
}

export type WaitMachine = Pick<
  Machine,
  | "name"
  | "version"
  | "connection"
  | "logins"
  | "pushes"
  | "t3"
  | "os"
  | "readiness"
  | "ssh"
  | "runsSail"
  | "projectsSetUp"
>;

/**
 * Why `machine` can't start a task now, or null when it can. With `project`, also whether that project has a folder
 * there. What the machine hasn't said yet stops nothing: the hand-over asks it.
 */
export function machineWait(
  machine: WaitMachine,
  project: { id: string; title: string; repository?: string | null } | null,
  providersInUse?: readonly ProviderId[],
): MachineWait | null {
  const { name } = machine;
  if (machine.connection === "needs-update" || (machine.connection === "connected" && machine.runsSail === false)) {
    return { reason: "update", detail: `${name} needs an update first` };
  }
  if (machine.connection === "unpaired") {
    return { reason: "offline", detail: `${name} no longer accepts this board; pair it again` };
  }
  if (machine.connection !== "connected") return { reason: "offline", detail: `${name} is offline` };
  // A project with no repository has nothing to check out, so it needs no folder.
  if (project?.repository && machine.projectsSetUp && !machine.projectsSetUp.includes(project.id)) {
    return { reason: "not-set-up", detail: `${project.title} isn't set up on ${name}` };
  }
  // Every run would fail on it: the machine goes by the board's providers, not by what is installed there.
  if (providersInUse?.length === 0) {
    return { reason: "no-provider", detail: "No provider is switched on in Settings → Agents" };
  }
  const headless = machineReadiness(machine, providersInUse).groups.find((g) => g.id === "headless");
  if (headless?.state === "unavailable") {
    return { reason: "signed-out", detail: `No agent is signed in on ${name}` };
  }
  return null;
}
