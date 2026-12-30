import { loadable } from "./loadable.logic";

export interface WindowScriptState<Script> {
  /** The script, once a load has succeeded. It stays, however often the window opens. */
  script: Script | null;
  /** The last load failed, so the window says so, also while it is tried again. */
  failed: boolean;
  retrying: boolean;
}

export interface WindowScript<Script> {
  getState: () => WindowScriptState<Script>;
  subscribe: (listener: () => void) => () => void;
  /** The window opened: loads the script unless it is there, afresh if it failed the last time. */
  opened: () => Promise<void>;
  /** Try again, in the window that says it failed. */
  retry: () => Promise<void>;
}

/**
 * The script of a window that opens over the board, loaded when it first opens. `load` is an `import()` of a module that
 * `IDLE_CHUNKS` (vite.config.ts) names, so it is there offline too.
 */
export function windowScript<Script>(load: () => Promise<Script>): WindowScript<Script> {
  const source = loadable(load);
  const listeners = new Set<() => void>();
  let state: WindowScriptState<Script> = { script: null, failed: false, retrying: false };
  const set = (next: WindowScriptState<Script>) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const run = async (retrying: boolean) => {
    if (state.script) return;
    set({ script: null, failed: retrying, retrying });
    await source.load();
    set({ script: source.script, failed: source.script === null, retrying: false });
  };
  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    opened: () => run(false),
    retry: () => run(true),
  };
}
