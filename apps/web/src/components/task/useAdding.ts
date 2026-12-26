import { type AddedRow, addRow, removeAdded, retryAdded, useAddingStore } from "./adding.logic";

const NONE: readonly AddedRow[] = [];

/**
 * New rows on their way to the server, to show where they will go until the real ones are in. They go one after another,
 * so that they end up in the order they were typed. A refused one stays, to try again or to remove: what was typed isn't
 * lost, and the field isn't opened again under someone who has moved on. `list` names the list they go in, whose rows
 * are still there after it was folded away.
 */
export function useAdding(list: string, save: (title: string) => Promise<unknown>) {
  return {
    rows: useAddingStore((s) => s.rows[list] ?? NONE),
    add: (title: string) => addRow(list, title, save),
    retry: (row: AddedRow) => retryAdded(list, row, save),
    remove: (key: number) => removeAdded(list, key),
  };
}
