import { useEffect, useSyncExternalStore } from "react";
import type { WindowScript } from "~/lib/windowScript.logic";

/** A window's script, loaded as the window opens. Not `React.lazy`, which remembers a failed load for good. */
export function useWindowScript<Script>(open: boolean, source: WindowScript<Script>) {
  const state = useSyncExternalStore(source.subscribe, source.getState);
  useEffect(() => {
    if (open) void source.opened();
  }, [open, source]);
  return { ...state, retry: () => void source.retry() };
}
