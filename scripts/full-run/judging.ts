import type { PartResult } from "./run.ts";
import { KEEP_RUNS, type State } from "./state.ts";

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

export interface Ended {
  commit: string;
  at: string;
  url: string;
  verdict: Verdict;
  needs: Needs;
  results: PartResult[];
  /** What `takesOver` says of the commit. */
  ahead: boolean;
}

/**
 * Whether main's state goes on from this commit. A run can be of any commit: an older one, which a release asks for,
 * doesn't take the state back, and one of a branch never becomes it, as no commit of main would come after that.
 */
export function takesOver(
  commit: string,
  {
    green,
    main,
    isBehind,
  }: { green: string | null; main: string; isBehind: (commit: string, other: string) => boolean },
): boolean {
  if (!isBehind(commit, main)) return false;
  return !green || isBehind(green, commit) || !isBehind(green, main);
}

export function nextState(state: State, { commit, at, url, verdict, needs, results, ahead }: Ended): State {
  const here = { commit, at };
  const { ok, failures } = verdict;
  // Red and then green on the same commit is luck too, even when the rerun within a run didn't help.
  const before = ok ? state.runs.filter((run) => run.commit === commit && !run.ok).flatMap((run) => run.failures) : [];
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
    image: built("image", state.image),
    mac: built("mac", state.mac),
    seconds: { linux: seconds("linux"), windows: seconds("windows") },
    runs: [{ commit, at, ok, url, failures, unsteady }, ...state.runs].slice(0, KEEP_RUNS),
  };
}
