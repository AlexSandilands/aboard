import { emptyListReason, listAllows, onlyPickedTasks, type MachineList } from "@repo/contracts";
import type { Services } from "../../services/types.ts";

// Which machines a pick may choose from (docs/features/fleet.md#several-machines, ADR 0054): the list the user chose, if
// any, and what each machine's Takes new work says. Every place that picks one asks here, so none reaches a machine the
// user left out.

/** What was chosen for the work: a list, or a machine by name. Neither on Any machine. */
export interface PickedFor {
  list?: MachineList | undefined;
  machineId?: string | null;
}

/** The board's machines the choice lets it pick, in the board's order. */
export const machinesFor = (services: Pick<Services, "fleet">, { list }: PickedFor) =>
  services.fleet.list().filter((machine) => listAllows(list, machine.id));

/** Why there are none of them (`pickMachine`'s `none`); undefined without a list, for the pick's own words. */
export const noneFor = ({ list }: PickedFor): string | undefined => (list ? emptyListReason(list) : undefined);

/**
 * Why the board doesn't pick a machine that only takes tasks the user picks it for, or null. Naming it picks it, and so
 * does putting it under Only these; Any machine and Any except these don't. `takesWork` is what the machine is set to, for
 * a caller that has read it already.
 */
export function leftOut(
  services: Pick<Services, "fleet">,
  machine: { id: string; name: string },
  { list, machineId }: PickedFor,
  takesWork = services.fleet.takesWork(machine.id),
): { detail: string } | null {
  if (takesWork !== "picked") return null;
  const picked = machineId === machine.id || (list?.mode === "only" && list.ids.includes(machine.id));
  return picked ? null : { detail: onlyPickedTasks(machine.name) };
}
