// The boards a machine works for, on its card (ADR 0038).
import type { SailLimits, SailLimitsOverride } from "@repo/contracts";
import { MACHINE_LIMIT_MAX } from "~/components/task/runOn.logic";

// The machine card's table: how many tasks the machine takes at once, then each board's own number.

export const LIMIT_LABEL = "Tasks at once";

/** A board's cell: its own number, or the machine's shown in gray as what it follows. */
export function boardCell(
  own: SailLimitsOverride | null,
  machine: SailLimits | null,
): { value: string; follows: boolean; placeholder: string } {
  const set = own?.maxConcurrent;
  return {
    value: set === undefined ? "" : String(set),
    follows: set === undefined,
    placeholder: machine ? String(machine.maxConcurrent) : "",
  };
}

/** The machine's limits after the user typed `text` in its cell, as the limits route takes them; or why not. */
export function editMachineLimit(text: string): { input: SailLimits } | { problem: string } {
  const typed = text.trim();
  if (typed === "") return { problem: `${LIMIT_LABEL} needs a number.` };
  const value = Number(typed);
  if (!Number.isInteger(value) || value <= 0) return { problem: `${LIMIT_LABEL} is a whole number above 0.` };
  if (value > MACHINE_LIMIT_MAX) return { problem: `${LIMIT_LABEL} is ${MACHINE_LIMIT_MAX} at most.` };
  return { input: { maxConcurrent: value } };
}

/**
 * What a board asks for itself after the user typed `text` in its cell, or why it can't be. An empty cell follows the
 * machine again. A number above the machine's would be no ceiling, so it is refused.
 */
export function editOverride(
  machine: SailLimits | null,
  text: string,
): { limits: SailLimitsOverride | null } | { problem: string } {
  if (text.trim() === "") return { limits: null };
  const edit = editMachineLimit(text);
  if ("problem" in edit) return edit;
  if (machine && edit.input.maxConcurrent > machine.maxConcurrent) {
    return { problem: `The machine's own limit is ${machine.maxConcurrent}, so a board can't have more.` };
  }
  return { limits: edit.input };
}

/** What a board's row says under its name: whether the machine takes its work, and whether it set a limit for itself. */
export function boardRowNote(on: boolean, own: SailLimitsOverride | null): string {
  if (!on) return "Takes nothing new from it; what it has is finished there";
  return own?.maxConcurrent === undefined ? "Follows the machine" : "Own limit";
}
