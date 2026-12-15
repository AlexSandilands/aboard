// The boards on connected machines' own computers, on the Boards page, and the boards a machine works for, on its card
// (docs/features/boards.md#boards-on-other-machines, ADR 0037).
import {
  SAIL_LIMIT_KEYS,
  type Machine,
  type MachineLocalBoard,
  type MachineLocalBoards,
  type SailLimits,
  type SailLimitsOverride,
} from "@repo/contracts";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { MACHINE_LIMIT_MAX } from "~/components/task/runOn.logic";

export type MachinePlace = Machine & { localBoards: MachineLocalBoards };

/** The machines whose boards the Boards page shows: each that has said which it has, by name. */
export const machinePlaces = (machines: readonly Machine[]): MachinePlace[] =>
  machines
    .filter((machine): machine is MachinePlace => machine.localBoards !== null)
    .toSorted((a, b) => a.name.localeCompare(b.name));

/** What a machine's heading says of it: whether its boards can be changed now, and if not, why and when it was seen. */
export function placeStatus({ localBoards, connection, lastSeenAt }: MachinePlace): {
  online: boolean;
  /** The dot's label: a machine that is connected but can't change its boards isn't offline. */
  label: string;
  text: string;
  /** What the group says when no board is known there. */
  empty: string;
} {
  // A machine with no board server running reports none, so an empty list away from one says nothing of what is stored.
  const empty = localBoards.live ? "No boards are stored there." : "None known: its board server hasn't listed them.";
  if (localBoards.live) return { online: true, label: "Online", text: "Online", empty };
  if (connection !== "connected") {
    const seen = lastSeenAt ? `Last seen ${formatRelativeTimeLabel(lastSeenAt)}` : "Not seen yet";
    return { online: false, label: "Offline", text: `${seen} · nothing can be changed until it is back`, empty };
  }
  return {
    online: false,
    label: "Can't be changed now",
    text: localBoards.why ?? "Its boards can't be changed now",
    empty,
  };
}

/** Its boards as the page lists them: those in use first, then the archived ones. */
export const placeBoards = ({ boards }: MachineLocalBoards): MachineLocalBoard[] => [
  ...boards.filter(({ state }) => state !== "archived"),
  ...boards.filter(({ state }) => state === "archived"),
];

export interface MachineBoardActions {
  rename: boolean;
  archive: boolean;
  restore: boolean;
  /** One that couldn't be opened there is tried again. */
  retry: boolean;
  delete: boolean;
}

/**
 * What the owner can do with a board on a machine's computer: what the Boards page there offers, while the machine
 * can be asked. The machine checks again by its own rules, which may still refuse (agents at work there).
 */
export function machineBoardActions(
  board: MachineLocalBoard,
  { boards, live }: MachineLocalBoards,
  canManage: boolean,
): MachineBoardActions {
  const can = canManage && live;
  const others = boards.some(({ id, state }) => id !== board.id && state !== "archived");
  return {
    rename: can,
    archive: can && board.state === "open" && others,
    restore: can && board.state === "archived",
    retry: can && board.state === "failed",
    delete: can && board.state !== "open" && others,
  };
}

/** Where a board is, in a question about it. */
export const onMachine = (name: string): string => `This board is stored on ${name}.`;

// The machine card's table: the machine's limits, then each board's own.

export type LimitKey = (typeof SAIL_LIMIT_KEYS)[number];

export const LIMIT_LABELS: Record<LimitKey, string> = {
  maxConcurrent: "Tasks at once",
  dailyRunCap: "Runs a day",
  dailySpendCapUsd: "Spend a day ($)",
  quietHours: "Quiet hours",
};

/** A limit as a cell shows it; "" for none (no cap, no quiet hours). */
export function limitText(limits: SailLimitsOverride, key: LimitKey): string {
  switch (key) {
    case "quietHours": {
      const quiet = limits.quietHours;
      return quiet?.enabled ? `${quiet.start}–${quiet.end}` : "";
    }
    default: {
      const value = limits[key];
      return value === null || value === undefined ? "" : String(value);
    }
  }
}

/** A board's cell: its own value, or the machine's shown in gray as what it follows. */
export function boardCell(
  own: SailLimitsOverride | null,
  machine: SailLimits | null,
  key: LimitKey,
): { value: string; follows: boolean; placeholder: string } {
  const set = own !== null && own[key] !== undefined && own[key] !== null;
  const machineText = machine ? limitText(machine, key) : "";
  return {
    value: set && own ? limitText(own, key) : "",
    follows: !set,
    placeholder: machineText || (key === "quietHours" ? "None" : "No cap"),
  };
}

const QUIET = /^\s*([01]?\d|2[0-3]):([0-5]\d)\s*[-–to ]+\s*([01]?\d|2[0-3]):([0-5]\d)\s*$/;
const clock = (h: string, m: string) => `${h.padStart(2, "0")}:${m}`;

/**
 * A limit as the user typed it in a cell: its value, null for none (no cap, no quiet hours), or why it can't be. Tasks
 * at once always has a number.
 */
export function parseLimit(
  key: LimitKey,
  text: string,
): { value: number | SailLimits["quietHours"] | null } | { problem: string } {
  const typed = text.trim();
  if (key === "quietHours") {
    if (typed === "") return { value: null };
    const match = QUIET.exec(typed);
    if (!match) return { problem: "Quiet hours are two times, such as 22:00–07:00." };
    return { value: { enabled: true, start: clock(match[1]!, match[2]!), end: clock(match[3]!, match[4]!) } };
  }
  if (typed === "") {
    return key === "maxConcurrent" ? { problem: "Tasks at once needs a number." } : { value: null };
  }
  const value = Number(typed);
  const whole = key !== "dailySpendCapUsd";
  if (!Number.isFinite(value) || value <= 0 || (whole && !Number.isInteger(value))) {
    return { problem: `${LIMIT_LABELS[key]} is ${whole ? "a whole number" : "an amount"} above 0.` };
  }
  if (key === "maxConcurrent" && value > MACHINE_LIMIT_MAX) {
    return { problem: `Tasks at once is ${MACHINE_LIMIT_MAX} at most.` };
  }
  return { value };
}

/** The machine's limits after the user typed `text` in its cell, as the limits route takes them; or why not. */
export function editMachineLimit(key: LimitKey, text: string): { input: Partial<SailLimits> } | { problem: string } {
  const parsed = parseLimit(key, text);
  if ("problem" in parsed) return parsed;
  if (key === "quietHours") {
    const quiet = parsed.value as SailLimits["quietHours"] | null;
    return { input: { quietHours: quiet ?? { enabled: false, start: "22:00", end: "07:00" } } };
  }
  const input: Partial<SailLimits> = { [key]: parsed.value };
  return { input };
}

/**
 * What a board asks for itself after the user typed `text` in a cell: the new override, or why it can't be. An empty
 * cell follows the machine again. A number above the machine's would be no ceiling, so it is refused.
 */
export function editOverride(
  own: SailLimitsOverride | null,
  machine: SailLimits | null,
  key: LimitKey,
  text: string,
): { limits: SailLimitsOverride | null } | { problem: string } {
  const next: SailLimitsOverride = { ...own };
  const parsed = parseLimit(key, text);
  if (text.trim() === "") {
    delete next[key];
  } else if ("problem" in parsed) {
    return parsed;
  } else if (key === "quietHours") {
    next.quietHours = parsed.value as SailLimits["quietHours"];
  } else {
    const value = parsed.value as number;
    const ceiling = machine?.[key] ?? null;
    if (ceiling !== null && value > ceiling) {
      return { problem: `The machine's own limit is ${ceiling}, so a board can't have more.` };
    }
    next[key] = value;
  }
  return { limits: Object.keys(next).length === 0 ? null : next };
}

/** What a board's row says under its name: whether the machine takes its work, and what it set for itself. */
export function boardRowNote(on: boolean, own: SailLimitsOverride | null): string {
  if (!on) return "Takes nothing new from it; what it has is finished there";
  const set = SAIL_LIMIT_KEYS.filter((key) => own?.[key] !== undefined && own?.[key] !== null);
  return set.length === 0
    ? "Follows the machine"
    : `Own ${set.map((key) => LIMIT_LABELS[key].toLowerCase().replace(" ($)", "")).join(", ")}`;
}
