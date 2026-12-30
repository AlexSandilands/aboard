import type { CSSProperties } from "react";

// How a machine's colour looks: the letter and pill of a card's machine number (MachineNumber) and the "on Engine" label
// on Sail run and usage rows (MachineLabel), so the two read as the same thing.

interface MachineTone {
  /** Sets the hue the classes take their colours from. */
  style?: CSSProperties;
  /** The line around the number of a task that will run there; it needs an inset shadow. */
  outline: string;
  /** The fill behind a machine's mark, where the task runs. */
  fill: string;
  /** A machine's letter or name, on the fill or in the outline. */
  ink: string;
  /** The letter of a task that ran there: the ink on the card itself, faded in dark. */
  ran: string;
}

/**
 * Only the hue varies, as with labels (labels.logic.ts): the fixed lightness keeps every machine's letter readable in
 * both themes (machineTone.test.ts).
 */
export const MACHINE_TONE = {
  outline: "shadow-[color:oklch(0.62_0.17_var(--machine-hue)/0.6)]",
  fill: "bg-[oklch(0.62_0.17_var(--machine-hue)/0.2)]",
  ink: "text-[oklch(0.46_0.16_var(--machine-hue))] dark:text-[oklch(0.79_0.15_var(--machine-hue))]",
  ran: "text-[oklch(0.46_0.16_var(--machine-hue))] dark:text-[oklch(0.79_0.15_var(--machine-hue)/0.7)]",
} as const;

/** A machine with no colour the board knows: one that was removed. */
const NO_COLOR: MachineTone = {
  outline: "shadow-violet-500/45",
  fill: "bg-violet-500/14",
  ink: "text-violet-700 dark:text-violet-300",
  ran: "text-violet-700 dark:text-violet-300/60",
};

/** A machine whose colour can't be told yet, because the machines haven't loaded. */
const NEUTRAL: MachineTone = {
  outline: "shadow-border",
  fill: "bg-secondary",
  ink: "text-secondary-foreground",
  ran: "text-muted-foreground",
};

/** `hue` null is a machine the board doesn't have (violet), undefined one it can't tell the colour of yet (neutral). */
export function machineTone(hue: number | null | undefined): MachineTone {
  if (hue === undefined) return NEUTRAL;
  return hue === null ? NO_COLOR : { ...MACHINE_TONE, style: { "--machine-hue": hue } as CSSProperties };
}

/** How something names a machine. */
export interface NamedMachine {
  /** Its id on the board, as a Sail run has it. */
  machineId?: string | undefined;
  /** What it is found by when there is no id, as on a usage row. */
  name: string;
}

/** The colour of a machine; null when the board doesn't have it, or only its name is known and two machines share it. */
export function machineColorOf(
  machines: ReadonlyArray<{ id: string; name: string; color: number | null }>,
  { machineId, name }: NamedMachine,
): number | null {
  const found = machines.filter((m) => (machineId === undefined ? m.name === name : m.id === machineId));
  return found.length === 1 ? found[0]!.color : null;
}
