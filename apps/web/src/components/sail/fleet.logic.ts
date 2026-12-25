import type { SailMachine } from "@repo/contracts";

// Sail on connected machines, as the settings show it (docs/features/fleet.md#sail-on-the-machine).

/** The machines that run Sail (or haven't said yet), in the order listed. */
function limitMachines(machines: readonly SailMachine[]): SailMachine[] {
  return machines.filter((m) => m.runsSail !== false);
}

/**
 * The machines Pause Sail, as it stands, hasn't reached: they still run (or still hold back) their tasks' Sail as
 * before. Empty when every machine has it.
 */
export function pauseNotDelivered(machines: readonly SailMachine[]): SailMachine[] {
  // Unknown (not heard from since the board started) isn't said to be behind: it may well have it.
  return limitMachines(machines).filter((m) => m.pauseDelivered === false);
}

/** The sentence beside Pause Sail for the machines it hasn't reached; null when it has reached them all. */
export function pauseDeliveryText(machines: readonly SailMachine[], paused: boolean): string | null {
  const waiting = pauseNotDelivered(machines);
  if (waiting.length === 0) return null;
  const names = listNames(waiting.map((m) => m.name));
  const verb = waiting.length === 1 ? "hasn't" : "haven't";
  return paused
    ? `${names} ${verb} got Pause Sail yet, so ${waiting.length === 1 ? "it" : "they"} may still start runs; it reaches ${waiting.length === 1 ? "it" : "them"} once connected.`
    : `${names} ${verb} heard Sail resumed yet, so ${waiting.length === 1 ? "it stays" : "they stay"} paused until connected.`;
}

/** Which machines don't follow the number of agents at once for every machine; null when all do. */
export function ownNumberText(machines: readonly SailMachine[]): string | null {
  const own = machines.filter((m) => m.ownLimits.includes("maxConcurrent"));
  if (own.length === 0) return null;
  return own.length === 1
    ? `${own[0]!.name} has its own number, ${own[0]!.limits.maxConcurrent}`
    : `${own.length} machines have their own number`;
}

/** "a", "a and b", "a, b and c". */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
