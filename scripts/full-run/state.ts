/** What the full run remembers between its runs, kept beside the test map (scripts/check/store.ts). */
export interface State {
  version: 1;
  /** The newest commit of main whose full run passed. */
  green: { commit: string; at: string } | null;
  /** The red spell main is in, or null while it is green. */
  red: Red | null;
  /** The commit each of these was last built at with success. */
  image: { commit: string; at: string } | null;
  mac: { commit: string; at: string } | null;
  /** Seconds each test file took, per system, to split the next run evenly. */
  seconds: { linux: Record<string, number>; windows: Record<string, number> };
  /** The last runs, newest first. */
  runs: Run[];
}

export interface Red {
  /** When its first run ended: what tells one spell from the next, as the same commit can go red, green and red again. */
  since: string;
  /** The commit it began at. */
  first: string;
  /** The newest commit that failed, and its last run. */
  commit: string;
  url: string;
  failures: string[];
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
  red: null,
  image: null,
  mac: null,
  seconds: { linux: {}, windows: {} },
  runs: [],
};
export const KEEP_RUNS = 30;

/** The runs of a commit that failed since it last passed, newest first. */
export function failedRuns({ runs }: State, commit: string): Run[] {
  const ofCommit = runs.filter((run) => run.commit === commit);
  const passed = ofCommit.findIndex(({ ok }) => ok);
  return passed === -1 ? ofCommit : ofCommit.slice(0, passed);
}

export function readState(text: string | null): State {
  if (!text) return EMPTY;
  const state = JSON.parse(text) as State;
  if (state.version !== 1) throw new Error(`The full run's state has version ${String(state.version)}, this reads 1`);
  return state;
}
