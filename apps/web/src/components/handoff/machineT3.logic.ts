// The hand-off's T3 Code entry for a task a machine holds (docs/features/fleet.md#its-project-in-t3-code):
// its thread starts in that machine's T3 Code, in the project's checkout there, so what decides the entry is that
// machine and its T3 Code, never the board's own.
import { providerActive, type AppSettings, type Machine, type MachineProjectT3, type TaskHold } from "@repo/contracts";

/** Whether T3 Code is in the hand-off menus at all: added and on in Settings › Agents, and not hidden from them. */
export const t3InMenus = (
  settings: (Pick<AppSettings, "providers"> & Partial<Pick<AppSettings, "handoffMenus">>) | undefined,
  /** A board in the cloud has no apps of its own to add as providers: the machine's T3 Code is what counts. */
  inCloud = false,
): boolean => (inCloud || providerActive(settings, "t3-code")) && settings?.handoffMenus?.["t3-code"] !== false;

/** Whether the machine's T3 Code is connected well enough to ask it about the project: that's when to read it. */
export const askMachineT3 = (machine: Pick<Machine, "connection" | "t3"> | undefined): boolean =>
  machine?.connection === "connected" && machine.t3?.state === "connected";

/**
 * Whether a held task's thread can start in its machine's T3 Code, and why not. A state not known yet (loading, or a
 * machine too old to say) leaves it on: the launch window then says what the machine answers.
 */
export function heldT3Entry(
  hold: Pick<TaskHold, "machineId" | "machineName">,
  machine: Pick<Machine, "name" | "connection" | "t3"> | undefined,
  project: MachineProjectT3 | undefined,
  projectTitle: string,
): { enabled: boolean; reason: string | null } {
  const name = machine?.name ?? hold.machineName;
  const off = (reason: string) => ({ enabled: false, reason });
  if (!machine || machine.connection !== "connected") return off(`${name} isn't connected`);
  switch (machine.t3?.state) {
    case "connected":
      break;
    case "read-only":
      return off(`T3 Code on ${name} is connected read-only; pair a link that allows “Operate tasks”`);
    case "not-running":
      return off(`T3 Code isn't running on ${name}`);
    case "not-connected":
    case "error":
      return off(`T3 Code on ${name} isn't connected; connect it under Settings › Fleet › ${name}`);
    default:
      // A runner too old to report its T3 Code: it may still start the thread.
      return { enabled: true, reason: null };
  }
  const where = `Settings › Fleet › ${name} › Projects`;
  switch (project?.state) {
    case "not-in-t3":
      return off(`${projectTitle} isn't a project in T3 Code on ${name} yet; add it under ${where}`);
    case "gone":
      return off(`${projectTitle}'s project in T3 Code on ${name} was removed; add it again under ${where}`);
    case "not-connected":
      return off(project.detail ?? `T3 Code on ${name} isn't connected`);
    default:
      return { enabled: true, reason: null };
  }
}
