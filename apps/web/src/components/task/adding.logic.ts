import { create } from "zustand";
import { holdDraftsOf } from "~/lib/drafts";

export interface AddedRow {
  key: number;
  title: string;
  refused: boolean;
}

interface AddingState {
  /** By the list they go in. */
  rows: Readonly<Record<string, readonly AddedRow[]>>;
}

/** Outside the list they go in: that is gone while its section or phase is folded, and a refused row has to outlive it. */
export const useAddingStore = create<AddingState>()(() => ({ rows: {} }));
// One that waits its turn or was refused is nowhere else.
holdDraftsOf(useAddingStore, ({ rows }) => Object.keys(rows).length > 0);

/** The end of each list's queue. */
const queues = new Map<string, Promise<void>>();
let keys = 0;

const change = (list: string, fn: (rows: readonly AddedRow[]) => readonly AddedRow[]) =>
  useAddingStore.setState(({ rows: { [list]: rows = [], ...others } }) => {
    const next = fn(rows);
    return { rows: next.length > 0 ? { ...others, [list]: next } : others };
  });

const mark = (list: string, key: number, refused: boolean) =>
  change(list, (rows) => rows.map((row) => (row.key === key ? { ...row, refused } : row)));

export const removeAdded = (list: string, key: number) => change(list, (rows) => rows.filter((row) => row.key !== key));

type Save = (title: string) => Promise<unknown>;

function send(list: string, { key, title }: AddedRow, save: Save) {
  const before = queues.get(list);
  const run = async () => {
    await before;
    try {
      await save(title);
      removeAdded(list, key);
    } catch {
      mark(list, key, true);
    }
    if (queues.get(list) === sent) queues.delete(list);
  };
  const sent = run();
  queues.set(list, sent);
}

export function addRow(list: string, title: string, save: Save) {
  const row = { key: ++keys, title, refused: false };
  change(list, (rows) => [...rows, row]);
  send(list, row, save);
}

export function retryAdded(list: string, row: AddedRow, save: Save) {
  mark(list, row.key, false);
  send(list, row, save);
}
