import type { FoldedRow } from "@repo/contracts";

/** Rows under a heading of their own: a machine, say. */
export interface FoldedGroup {
  heading?: string;
  rows: readonly FoldedRow[];
}

export const itemsLabel = (n: number): string => (n === 1 ? "1 item" : `${n.toLocaleString()} items`);
