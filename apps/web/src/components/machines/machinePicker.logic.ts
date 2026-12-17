import type { Machine } from "@repo/contracts";

// Choosing one of the board's machines for work that runs there without a task: an export reading a skill, a ticket
// import, a folder or icon picker. Cortex has no disk of the user's, so the user picks the machine first; the server
// still checks it can take the work (operationMachine), as the machine may have gone since.

export type PickerMachine = Pick<Machine, "id" | "instanceId" | "name" | "connection" | "lastSeenAt" | "update">;

/**
 * Why a machine that is connected still can't be chosen for this, or null when it can: "No checkout of aboard". A
 * fragment in sentence case with no full stop, as the picker shows it beside the name.
 */
export type MachineFilter<M extends PickerMachine = Machine> = (machine: M) => string | null;

export interface MachineOption {
  id: string;
  name: string;
  /** The computer the desktop app runs on. */
  here: boolean;
  /** Why it can't be chosen now; null when it can. */
  reason: string | null;
}

/** "Offline since 14:02" today, "Offline since Dec 3" before; "Can't be reached" when it never answered. */
export function offlineSince(lastSeenAt: string | null, now: Date): string {
  if (!lastSeenAt) return "Can't be reached";
  const at = new Date(lastSeenAt);
  const when =
    now.toDateString() === at.toDateString()
      ? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : at.toLocaleDateString([], { month: "short", day: "numeric" });
  return `Offline since ${when}`;
}

/** Why the machine can't take work now, from its connection alone; null when it can. */
export function connectionReason(machine: PickerMachine, now: Date): string | null {
  switch (machine.connection) {
    case "connected":
      // Still listed as connected while it swaps itself for the new version, but gone for the moment.
      return machine.update?.state === "downloading" || machine.update?.state === "restarting" ? "Updating" : null;
    case "connecting":
      return "Connecting";
    case "unreachable":
      return offlineSince(machine.lastSeenAt, now);
    case "needs-update":
      return "Needs an update";
    case "revoked":
      return "Credential revoked";
  }
}

/**
 * The picker's entries: this computer first, then the machines that can be chosen, then those that can't, each in
 * the Fleet's order. A machine's connection decides before the caller's filter: offline says more than "no checkout".
 */
export function machineOptions<M extends PickerMachine>(
  machines: readonly M[],
  opts: { thisComputer: string | null; unavailable?: MachineFilter<M>; now: Date },
): MachineOption[] {
  const options = machines.map((machine) => ({
    id: machine.id,
    name: machine.name,
    here: opts.thisComputer !== null && machine.instanceId === opts.thisComputer,
    reason: connectionReason(machine, opts.now) ?? opts.unavailable?.(machine) ?? null,
  }));
  const rank = (option: MachineOption) => (option.here ? 0 : option.reason === null ? 1 : 2);
  // Array sort is stable, so each rank keeps the Fleet's order.
  return options.sort((a, b) => rank(a) - rank(b));
}

/** The machine chosen when the user hasn't: this computer when it can, else the first that can; null when none. */
export function defaultMachine(options: readonly MachineOption[]): string | null {
  return options.find((option) => option.reason === null)?.id ?? null;
}

/**
 * The machine the picker shows: `value` while it can still be chosen, else the default. A machine that went offline
 * after it was picked gives way, rather than leaving a choice the work would be refused on.
 */
export function shownMachine(value: string | null, options: readonly MachineOption[]): string | null {
  const chosen = value === null ? undefined : options.find((option) => option.id === value);
  return chosen && chosen.reason === null ? chosen.id : defaultMachine(options);
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** What the picker says in its place when no machine can be chosen; null when one can. */
export function noMachineText(options: readonly MachineOption[]): string | null {
  if (options.some((option) => option.reason === null)) return null;
  if (options.length === 0) return "No machine has joined this board yet. Add one in Settings › Integrations › Fleet.";
  const why = options.map((option) => `${option.name} (${lowerFirst(option.reason ?? "")})`).join(", ");
  return `No machine can do this now: ${why}.`;
}
