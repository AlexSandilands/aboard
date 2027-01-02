import type { PartResult } from "./run.ts";
import { failedRuns, KEEP_RUNS, type Red, type Run, type State } from "./state.ts";

/** How each job of the workflow ended, by its id: what `toJSON(needs)` gives. */
export type Needs = Record<string, { result: string; outputs?: Record<string, string> }>;

/**
 * The jobs that must have run, by name: one that the workflow's verdict stops waiting for, or that is renamed, is then
 * missing rather than forgotten. The optional ones run when the plan's output of that name asks for them.
 */
const REQUIRED = ["static", "linux", "windows", "windows-build"];
const OPTIONAL = ["image", "mac"];

export interface Verdict {
  ok: boolean;
  failures: string[];
  unsteady: string[];
  tests: number;
}

/**
 * Green only when everything the plan asked for succeeded and every part left its result. A job that was skipped,
 * cancelled or never started counts as failed unless the plan left it out: silence is never green.
 */
export function judgeRun(needs: Needs, results: PartResult[]): Verdict {
  const outputs = needs.plan?.outputs ?? {};
  const failures = results.flatMap(({ failures: found }) => found);
  if (needs.plan?.result !== "success") failures.push(`plan: ${needs.plan?.result ?? "missing"}`);
  for (const job of new Set([...REQUIRED, ...OPTIONAL, ...Object.keys(needs)])) {
    const result = needs[job]?.result ?? "missing";
    if (job === "plan" || result === "success") continue;
    if (result === "skipped" && OPTIONAL.includes(job) && outputs[job] === "false") continue;
    // A failed test job has said which tests failed, above.
    if (result === "failure" && results.some((r) => r.system === job && r.failures.length > 0)) continue;
    failures.push(`${job}: ${result}`);
  }
  for (const system of ["linux", "windows"] as const) {
    const expected = JSON.parse(outputs[system] || "[]") as number[];
    if (expected.length === 0) failures.push(`${system}: the plan gave it no tests`);
    for (const part of expected) {
      if (!results.some((r) => r.system === system && r.part === part))
        failures.push(`${system}: part ${part} left no result`);
    }
  }
  return {
    ok: failures.length === 0,
    failures: [...new Set(failures)],
    unsteady: [...new Set(results.flatMap(({ unsteady }) => unsteady))].sort(),
    tests: results.filter(({ system }) => system === "linux").reduce((sum, { tests }) => sum + tests, 0),
  };
}

/**
 * Tells how the run ended. Green is said last, once all that comes with it is kept: a release and the next run go by the
 * status alone. Red is said first, so that nothing that goes wrong after it can hide it.
 */
export function conclude(ok: boolean, { keep, setStatus }: { keep: () => void; setStatus: () => void }): void {
  if (!ok) setStatus();
  keep();
  if (ok) setStatus();
}

/** How often a commit is tried again by itself when GitHub had no machine for a job. */
const RETRIES = 2;

/**
 * Whether all that a run lacked was a machine: GitHub ends a job as abandoned when it found none for it. That is red
 * like the rest, but says nothing about the commit. A part of the tests that was abandoned also left no result, which
 * could have other causes, so that run failed like any other.
 */
const lackedOnlyMachines = ({ failures }: Run) =>
  failures.length > 0 && failures.every((failure) => /^[\w-]+: abandoned$/.test(failure));

/**
 * Whether a commit is to be tried again after its last run. Only the one main is at: the run of a later one judges its
 * changes too, and a release's run is the release's to repeat. Asked when that run ends, and again when the new one
 * starts, as main can move in between.
 */
export function retriesRun(
  state: State,
  { commit, event, main }: { commit: string; event: string; main: string | null },
): boolean {
  const [last] = failedRuns(state, commit);
  if (!last || event === "release" || commit !== main || !lackedOnlyMachines(last)) return false;
  return failedRuns(state, commit).filter(lackedOnlyMachines).length <= RETRIES;
}

export interface Ended {
  commit: string;
  at: string;
  url: string;
  verdict: Verdict;
  needs: Needs;
  results: PartResult[];
  history: History;
}

/** How commits stand to each other, and the commit main is at. */
export interface History {
  main: string;
  /** Whether a commit is the other one, or comes before it. */
  isBehind: (commit: string, other: string) => boolean;
}

/**
 * Whether main's state goes on from this commit. A run can be of any commit: an older one, which a release asks for,
 * doesn't take the state back, and one of a branch never becomes it, as no commit of main would come after that.
 */
export function takesOver(commit: string, green: string | null, { main, isBehind }: History): boolean {
  if (!isBehind(commit, main)) return false;
  return !green || isBehind(green, commit) || !isBehind(green, main);
}

/**
 * The red spell main is in after a run. Only a green run of its newest red commit, or of a later one, ends it: a
 * release's run of an older commit can end green meanwhile. Nor does an older commit that fails begin one.
 */
function redAfter({ red, green }: State, { commit, at, url, verdict, history: { main, isBehind } }: Ended): Red | null {
  if (!isBehind(commit, main)) return red;
  // One that main no longer has, after a rewrite say, mustn't hold it red for good.
  const standing = red && isBehind(red.commit, main) ? red : null;
  if (verdict.ok) return standing && isBehind(standing.commit, commit) ? null : standing;
  if (standing && commit !== standing.commit && isBehind(commit, standing.commit)) return standing;
  if (green && commit !== green.commit && isBehind(commit, green.commit)) return standing;
  return {
    since: standing?.since ?? at,
    first: standing?.first ?? commit,
    commit,
    url,
    failures: verdict.failures,
  };
}

export function nextState(state: State, ended: Ended): State {
  const { commit, at, url, verdict, needs, results, history } = ended;
  const here = { commit, at };
  const { ok, failures } = verdict;
  const ahead = takesOver(commit, state.green?.commit ?? null, history);
  // Red and then green on the same commit is luck too, even when the rerun within a run didn't help. Said once: a
  // release's run beside main's can go over the commit again.
  const before = ok ? failedRuns(state, commit).flatMap((run) => run.failures) : [];
  const lucky = before.flatMap((failure) => /^(?:linux|windows): (\S+\.test\.tsx?)/.exec(failure)?.[1] ?? []);
  const unsteady = [...new Set([...verdict.unsteady, ...lucky])].sort();
  const seconds = (system: PartResult["system"]) => {
    const ran = results.filter((result) => result.system === system).map((result) => result.seconds);
    // A part that is missing from a red run keeps the times its files had.
    return Object.assign({}, ...(ok ? ran : [state.seconds[system], ...ran])) as Record<string, number>;
  };
  const built = (job: string, old: State["mac"]) => (needs[job]?.result === "success" && ahead ? here : old);
  return {
    version: 1,
    green: ok && ahead ? here : state.green,
    red: redAfter(state, ended),
    image: built("image", state.image),
    mac: built("mac", state.mac),
    seconds: { linux: seconds("linux"), windows: seconds("windows") },
    runs: [{ commit, at, ok, url, failures, unsteady }, ...state.runs].slice(0, KEEP_RUNS),
  };
}
