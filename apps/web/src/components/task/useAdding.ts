import { useRef, useState } from "react";

interface Waiting {
  key: number;
  title: string;
}

/**
 * New rows on their way to the server, to show as waiting until the real ones are in. They go one after another, so that
 * they end up in the order they were typed. `add` rejects as `save` does.
 */
export function useAdding(save: (title: string) => Promise<unknown>) {
  const [waiting, setWaiting] = useState<readonly Waiting[]>([]);
  const last = useRef<Promise<unknown>>(Promise.resolve());
  const keys = useRef(0);
  const add = async (title: string) => {
    const row = { key: ++keys.current, title };
    setWaiting((rows) => [...rows, row]);
    const send = () => save(title);
    const saved = last.current.then(send, send);
    last.current = saved;
    try {
      await saved;
    } finally {
      setWaiting((rows) => rows.filter((r) => r !== row));
    }
  };
  return { waiting, add };
}
