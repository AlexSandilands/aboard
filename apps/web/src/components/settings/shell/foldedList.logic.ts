/** A row of a `FoldedList`: a task's number, what it is, and the one thing that differs from row to row. */
export interface FoldedRow {
  number?: string;
  title: string;
  detail?: string;
}

/** Rows under a heading of their own: a machine, say. */
export interface FoldedGroup {
  heading?: string;
  rows: readonly FoldedRow[];
}

/** A line the server wrote, with the number of the task it starts with (`#12 Title`) apart. */
export function rowOf(line: string): FoldedRow {
  const [, number, title] = /^(#[A-Z]*\d+) (.+)$/s.exec(line) ?? [];
  return number && title ? { number, title } : { title: line };
}

export const itemsLabel = (n: number): string => (n === 1 ? "1 item" : `${n.toLocaleString()} items`);
