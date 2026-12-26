import { useRef, useState } from "react";

interface AddedRow {
  key: number;
  title: string;
  refused: boolean;
}

/**
 * New rows on their way to the server, to show where they will go until the real ones are in. They go one after another,
 * so that they end up in the order they were typed. A refused one stays, to try again or to remove: what was typed isn't
 * lost, and the field isn't opened again under someone who has moved on.
 */
export function useAdding(save: (title: string) => Promise<unknown>) {
  const [rows, setRows] = useState<readonly AddedRow[]>([]);
  const last = useRef<Promise<unknown>>(Promise.resolve());
  const keys = useRef(0);
  const remove = (key: number) => setRows((all) => all.filter((row) => row.key !== key));
  const mark = (key: number, refused: boolean) =>
    setRows((all) => all.map((row) => (row.key === key ? { ...row, refused } : row)));
  const send = ({ key, title }: AddedRow) => {
    last.current = last.current
      .then(() => save(title))
      .then(
        () => remove(key),
        () => mark(key, true),
      );
  };
  const add = (title: string) => {
    const row = { key: ++keys.current, title, refused: false };
    setRows((all) => [...all, row]);
    send(row);
  };
  const retry = (row: AddedRow) => {
    mark(row.key, false);
    send(row);
  };
  return { rows, add, retry, remove };
}
