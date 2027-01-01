/** What the full run remembers between its runs, kept beside the test map (scripts/check/store.ts). */
export interface State {
  version: 1;
  /** The newest commit of main whose full run passed. */
  green: { commit: string; at: string } | null;
  /** The commit each of these was last built at with success. */
  image: { commit: string; at: string } | null;
  mac: { commit: string; at: string } | null;
  /** Seconds each test file took, per system, to split the next run evenly. */
  seconds: { linux: Record<string, number>; windows: Record<string, number> };
  /** The last runs, newest first. */
  runs: Run[];
}

export interface Run {
  commit: string;
  at: string;
  ok: boolean;
  url: string;
  /** What failed, in words: a job, or a test file with its tests. */
  failures: string[];
  /** Test files that failed and then passed on the same commit. */
  unsteady: string[];
}

export const EMPTY: State = {
  version: 1,
  green: null,
  image: null,
  mac: null,
  seconds: { linux: {}, windows: {} },
  runs: [],
};
export const KEEP_RUNS = 30;

export function readState(text: string | null): State {
  if (!text) return EMPTY;
  const state = JSON.parse(text) as State;
  if (state.version !== 1) throw new Error(`The full run's state has version ${String(state.version)}, this reads 1`);
  return state;
}
