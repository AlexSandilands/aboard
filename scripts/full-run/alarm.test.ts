import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parseCheckOutput } from "../../packages/contracts/src/sail/customAutomations.ts";
import { nextState } from "./judging.ts";
import { EMPTY, type Run, type State } from "./state.ts";

const ALARM = fileURLToPath(new URL("alarm.cjs", import.meta.url));
const HOUR = 60 * 60 * 1000;
let origin: string;
let checkout: string;

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim();
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

/** A commit on origin's main, merged that many hours ago. */
function merge(hours: number, file?: string): string {
  const at = ago(hours);
  if (file) {
    mkdirSync(dirname(join(origin, file)), { recursive: true });
    writeFileSync(join(origin, file), "");
    git(origin, "add", file);
  }
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", at], {
    cwd: origin,
    env: { ...env, GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at },
  });
  return git(origin, "rev-parse", "HEAD");
}

const run = (commit: string, hours: number, more: Partial<Run> = {}): Run => ({
  commit,
  at: ago(hours),
  ok: true,
  url: `https://ci.example/${commit}`,
  failures: [],
  unsteady: [],
  ...more,
});

/** Publishes what the verdicts of these runs, newest first, leave behind. */
function publish(...runs: Run[]): void {
  const isBehind = (one: string, other: string) => {
    try {
      git(origin, "merge-base", "--is-ancestor", one, other);
      return true;
    } catch {
      return false;
    }
  };
  const state = runs.toReversed().reduce<State>((before, { commit, at, url, ok, failures, unsteady }) => {
    const verdict = { ok, failures, unsteady, tests: 1 };
    return nextState(before, { commit, at, url, verdict, needs: {}, results: [], history: { main: "main", isBehind } });
  }, EMPTY);
  writeFileSync(join(origin, ".git", "state"), JSON.stringify(state));
  const blob = git(origin, "hash-object", "-w", ".git/state");
  const tree = execFileSync("git", ["mktree"], { cwd: origin, env, input: `100644 blob ${blob}\tstate.json\n` });
  const commit = git(origin, "commit-tree", tree.toString().trim(), "-m", "state");
  git(origin, "update-ref", "refs/full-run/latest", commit);
}

interface Alarm {
  key: string;
  kind: string;
  failures: string[];
  commit?: string;
  firstRed?: string;
  spell?: string;
  judged?: string | null;
  urls?: string[];
  left?: number;
}

/** What it says, read as the board reads it. */
function alarms(): Alarm[] {
  const said = execFileSync(process.execPath, [ALARM], {
    env,
    input: JSON.stringify({ project: { path: checkout } }),
    encoding: "utf8",
    stdio: "pipe",
  });
  const read = parseCheckOutput(said);
  if (!read.ok) throw new Error(read.error);
  return read.items as unknown as Alarm[];
}

beforeEach(() => {
  origin = mkdtempSync(join(tmpdir(), "origin-"));
  checkout = mkdtempSync(join(tmpdir(), "checkout-"));
  git(origin, "init", "-q", "-b", "main");
  merge(100);
  git(checkout, "clone", "-q", origin, ".");
});
afterEach(() => {
  for (const folder of [origin, checkout]) rmSync(folder, { recursive: true, force: true });
});

it("is quiet while main is green, and when only a release of an older commit failed", () => {
  const old = merge(50);
  const now = merge(10);
  publish(run(old, 1, { ok: false, failures: ["static: failure"] }), run(now, 9));
  expect(alarms()).toEqual([]);
  // A commit merged just now has its run still to come.
  merge(1);
  expect(alarms()).toEqual([]);
});

it("calls one red spell the same whatever fails in it, and looks again at a new failure and after some hours", () => {
  const good = merge(20);
  const bad = merge(5);
  const failed = { ok: false, failures: ["linux: a.test.ts (x)"] };
  const runs = [run(bad, 4, failed), run(good, 19)];
  publish(...runs);
  const [first, ...others] = alarms();
  expect(others).toEqual([]);
  const spell = `red since ${runs[0]!.at}`;
  expect(first).toMatchObject({ spell, kind: "red", commit: bad, firstRed: bad, failures: failed.failures });
  expect(first!.judged).toBe(runs[0]!.at);

  const next = merge(2);
  const newer = run(next, 1, failed);
  publish(newer, ...runs);
  expect(alarms()).toMatchObject([{ key: first!.key, commit: next, firstRed: bad, judged: newer.at }]);
  publish(run(next, 1, { ok: false, failures: ["image: failure"] }), ...runs);
  expect(alarms()).toMatchObject([{ spell }]);
  expect(alarms()[0]!.key).not.toBe(first!.key);

  // Still red hours later: a fix may have been merged that didn't help.
  const long = run(bad, 8, failed);
  publish(run(next, 1, failed), long, run(good, 19));
  expect(alarms()).toMatchObject([{ spell: `red since ${long.at}`, key: expect.stringMatching(/:1$/) }]);
});

it("takes the same commit failing again after it passed for another spell", () => {
  const only = merge(50);
  const failed = { ok: false, failures: ["mac: failure"] };
  const yesterday = [run(only, 26, failed), run(only, 49)];
  publish(...yesterday);
  const [before] = alarms();
  publish(run(only, 25), ...yesterday);
  expect(alarms()).toEqual([]);
  publish(run(only, 1, failed), run(only, 25), ...yesterday);
  const [after] = alarms();
  expect(after).toMatchObject({ kind: "red", commit: only });
  expect(after!.spell).not.toBe(before!.spell);
  expect(after!.key).not.toBe(before!.key);
});

it("says so in a line the board takes when everything fails at once, with very long names", () => {
  const bad = merge(5);
  const failures = Array.from({ length: 400 }, (_, i) => `windows: ${i}.test.ts (${'"é\n'.repeat(2_000)})`);
  publish(run(bad, 4, { ok: false, failures }));
  const [alarm] = alarms();
  expect(alarm).toMatchObject({ kind: "red", commit: bad });
  expect(alarm!.failures.length).toBeGreaterThan(5);
  expect(alarm!.failures.length + alarm!.left!).toBe(400);
});

it("stays red when a release's run of an older commit ends green, until a commit with a fix does", () => {
  const good = merge(20);
  const bad = merge(5);
  const red = [run(bad, 4, { ok: false, failures: ["static: failure"] }), run(good, 19)];
  publish(...red);
  const [{ key } = { key: "" }] = alarms();
  publish(run(good, 2), ...red);
  expect(alarms()).toMatchObject([{ kind: "red", commit: bad, key }]);
  const fixed = merge(1);
  publish(run(fixed, 0), run(good, 2), ...red);
  expect(alarms()).toEqual([]);
});

it("is red from the start, before any run was green", () => {
  const only = merge(2);
  publish(run(only, 1, { ok: false, failures: ["mac: failure"] }));
  expect(alarms()).toMatchObject([{ kind: "red", failures: ["mac: failure"] }]);
});

it("says when the runs stop: main moved hours ago and nothing has judged it", () => {
  const seen = merge(20);
  merge(4);
  const last = run(seen, 19);
  publish(last);
  const spell = `silent since ${last.at}`;
  expect(alarms()).toMatchObject([{ kind: "silent", spell, key: expect.stringMatching(/:0$/) }]);
});

it("looks again every day while the runs stay stopped, as the same spell", () => {
  const seen = merge(90);
  merge(50);
  const last = run(seen, 89);
  publish(last);
  expect(alarms()).toMatchObject([{ spell: `silent since ${last.at}`, key: expect.stringMatching(/:2$/) }]);
});

it("says when no run has left a result hours after the workflow came", () => {
  const workflow = ".github/workflows/full-run.yml";
  expect(alarms()).toEqual([]);
  merge(1, workflow);
  expect(alarms()).toEqual([]);
  git(origin, "reset", "-q", "--hard", "HEAD~1");
  merge(4, workflow);
  expect(alarms()).toMatchObject([{ kind: "silent", key: "silent:never:0", spell: "silent from the start" }]);
  git(origin, "reset", "-q", "--hard", "HEAD~1");
  merge(30, workflow);
  expect(alarms()).toMatchObject([{ kind: "silent", key: "silent:never:1", spell: "silent from the start" }]);
});

it("names a test that keeps failing and then passing", () => {
  const now = merge(1);
  const unsteady = { unsteady: ["apps/a.test.ts"] };
  const runs = [run(now, 0, unsteady), run(now, 0, unsteady), run(now, 0)];
  publish(...runs);
  expect(alarms()).toEqual([]);
  const third = run(now, 0, { ...unsteady, url: "https://ci.example/third" });
  publish(third, ...runs);
  const urls = [third.url, runs[0]!.url, runs[1]!.url];
  expect(alarms()).toMatchObject([{ kind: "unsteady", failures: ["apps/a.test.ts"], urls }]);
});

it("fails, rather than staying quiet, when it can't reach the repository", () => {
  git(checkout, "remote", "set-url", "origin", join(origin, "gone"));
  expect(alarms).toThrow("does not appear to be a git repository");
});
