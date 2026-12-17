import type { FsBrowseResult, MachineProjectView } from "@repo/contracts";
import type { MachineFilter, PickerMachine } from "./machinePicker.logic";

// The folder pickers on Cortex, which has no disk of the user's (docs/features/fleet.md#projects-on-a-machine): the
// user picks a machine, then browses its folders, which it lists itself (`fs.browse`).

/** Where the browser opens: the folder already typed, else the home folder of the machine's user (""). */
export function browseFrom(typed: string): string {
  return typed.trim();
}

/** The browser's heading: the folder it lists, or what it waits for. */
export function browsedLabel(listing: Pick<FsBrowseResult, "path"> | undefined, machineName: string): string {
  return listing?.path ?? `${machineName}'s home folder`;
}

/**
 * Why a machine can't give the icon picker the images in a project's folder, or null when it can: the project's folder
 * there as it last said. A project keyed by a folder on a machine is on that machine only; a machine that can't say
 * (an older one, one not heard from) is left to the server, which says why if it can't.
 */
export function iconMachineFilter(
  project: { onMachine: { machineId: string } | null },
  checkoutOf: (machineId: string) => Pick<MachineProjectView, "state"> | undefined,
): MachineFilter<PickerMachine> {
  return (machine) => {
    if (project.onMachine)
      return project.onMachine.machineId === machine.id ? null : "Its folder is on another machine";
    switch (checkoutOf(machine.id)?.state) {
      case "not-set-up":
        return "Not set up";
      case "missing":
        return "Its folder isn't there any more";
      default:
        return null;
    }
  };
}

/** The bytes of a `data:` URL, as a file the icon picker reads like a dropped one. */
export function dataUrlBlob(dataUrl: string): Blob {
  const match = /^data:([^;,]+);base64,(.*)$/.exec(dataUrl);
  if (!match) throw new Error("Not a base64 data URL");
  const binary = atob(match[2] ?? "");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: match[1] });
}
