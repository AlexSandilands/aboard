// The machines of a provider or a skill, searched and filtered once there are more than a glance takes in, as on the
// Cortex page (cortex/machines.logic.ts).

import type { Machine } from "@repo/contracts";

export type RowFilter = "all" | "attention" | "offline";

export const ROW_FILTERS: ReadonlyArray<{ id: RowFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "attention", label: "Needs attention" },
  { id: "offline", label: "Offline" },
];

export interface RowSearch {
  query: string;
  filter: RowFilter;
}

export const NO_ROW_SEARCH: RowSearch = { query: "", filter: "all" };

/** A machine as the list it is in shows it. */
export interface MachineRow {
  name: string;
  note?: string | null;
  /** Something is wrong there with what the list is about. */
  attention: boolean;
  offline: boolean;
}

/** One that needs an update is connected; one still connecting may be in a moment. */
export const isOffline = ({ connection }: Pick<Machine, "connection">): boolean =>
  connection === "unreachable" || connection === "revoked";

const inFilter = (row: MachineRow, filter: RowFilter): boolean => filter === "all" || row[filter];

/** Whether a search and a filter leave the machine. The search reads its name and note. */
export function rowMatches(row: MachineRow, { query, filter }: RowSearch): boolean {
  const wanted = query.trim().toLowerCase();
  return inFilter(row, filter) && `${row.name} ${row.note ?? ""}`.toLowerCase().includes(wanted);
}

export const countRows = (rows: readonly MachineRow[]): Record<RowFilter, number> => ({
  all: rows.length,
  attention: rows.filter((row) => row.attention).length,
  offline: rows.filter((row) => row.offline).length,
});
