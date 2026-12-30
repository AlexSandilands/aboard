import { useEffect, useState } from "react";

/**
 * The script of a window that opens over the board, loaded when it first opens. Not `React.lazy`, which remembers a failed
 * load for good. `load` is an `import()` of a module that `IDLE_CHUNKS` (vite.config.ts) names, so it is there offline too.
 */
export function useWindowScript<Script>(open: boolean, load: () => Promise<Script>) {
  const [script, setScript] = useState<Script | null>(null);
  const [failed, setFailed] = useState(false);
  const wanted = open && !script && !failed;
  useEffect(() => {
    if (wanted)
      void load().then(
        (loaded) => setScript(() => loaded),
        () => setFailed(true),
      );
  }, [wanted, load]);
  return { script, failed, retry: () => setFailed(false) };
}
