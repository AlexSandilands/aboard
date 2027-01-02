import { describe, expect, it } from "vitest";
import { isGreen, STATUS } from "./github.ts";
import { conclude, type History, judgeRun, type Needs, nextState, retriesRun, takesOver } from "./judging.ts";
import { planRun } from "./planning.ts";
import { notReady } from "./readiness.ts";
import type { PartResult } from "./run.ts";
import { EMPTY, type State } from "./state.ts";

// The full run's word is what releases and the fix task go by, so it must never say green for what it didn't see.

const part = (system: PartResult["system"], number: number, more: Partial<PartResult> = {}): PartResult => ({
  system,
  part: number,
  seconds: { [`${system}${number}.test.ts`]: 1 },
  tests: 10,
  failures: [],
  unsteady: [],
  ...more,
});
const ok = { result: "success" };
const needs = (change: Needs = {}): Needs => ({
  plan: { ...ok, outputs: { run: "true", linux: "[1,2]", windows: "[1]", image: "true", mac: "false" } },
  static: ok,
  linux: ok,
  windows: ok,
  "windows-build": ok,
  image: ok,
  mac: { result: "skipped" },
  ...change,
});
const results = [part("linux", 1), part("linux", 2), part("windows", 1)];

describe("the verdict", () => {
  it("is green when all that was planned succeeded", () => {
    expect(judgeRun(needs(), results)).toMatchObject({ ok: true, failures: [], tests: 20 });
  });

  it.each<[string, Needs, PartResult[], string]>([
    ["a job failed", { static: { result: "failure" } }, results, "static: failure"],
    ["a job was cancelled", { windows: { result: "cancelled" } }, results, "windows: cancelled"],
    ["GitHub had no machine for the Mac app", { mac: { result: "abandoned" } }, results, "mac: abandoned"],
    ["a job that had to run was skipped", { static: { result: "skipped" } }, results, "static: skipped"],
    ["the image was planned and skipped", { image: { result: "skipped" } }, results, "image: skipped"],
    ["the Mac app ran unplanned and failed", { mac: { result: "failure" } }, results, "mac: failure"],
    ["a machine left no result", {}, results.slice(1), "linux: part 1 left no result"],
    ["the plan failed", { plan: { result: "failure" } }, [], "plan: failure"],
    [
      "the plan gave Windows no tests",
      { plan: { ...ok, outputs: { linux: "[1,2]", windows: "[]" } } },
      results,
      "windows",
    ],
    ["nothing is known at all", { plan: { result: "" } }, [], "plan: "],
  ])("is red when %s", (_when, change, left, why) => {
    const verdict = judgeRun(needs(change), left);
    expect(verdict.ok).toBe(false);
    expect(verdict.failures.join("\n")).toContain(why);
  });

  it.each(["static", "linux", "windows", "windows-build", "image", "mac"])(
    "is red when nothing is said of %s",
    (job) => {
      const { [job]: _gone, ...left } = needs();
      expect(judgeRun(left, results).failures).toContain(`${job}: missing`);
    },
  );

  it("says green only once everything that comes with it is kept, and red whatever happens then", () => {
    for (const green of [true, false]) {
      const said: string[] = [];
      const setStatus = () => void said.push("status");
      conclude(green, { keep: () => void said.push("kept"), setStatus });
      expect(said).toEqual(green ? ["kept", "status"] : ["status", "kept"]);
      const broken = () => {
        throw new Error("no store");
      };
      said.length = 0;
      expect(() => conclude(green, { keep: broken, setStatus })).toThrow("no store");
      expect(said).toEqual(green ? [] : ["status"]);
    }
  });

  it("names the tests that failed rather than the job they were in", () => {
    const broken = part("windows", 1, { failures: ["windows: a.test.ts (is right)"] });
    const verdict = judgeRun(needs({ windows: { result: "failure" } }), [...results.slice(0, 2), broken]);
    expect(verdict.failures).toEqual(["windows: a.test.ts (is right)"]);
  });
});

const at = "2027-01-01T12:00:00.000Z";
const line = ["old", "one", "two", "three", "four"];
/** Main is one line of commits. */
const history: History = { main: "four", isBehind: (one, other) => line.indexOf(one) <= line.indexOf(other) };
const end = (state: State, commit: string, change: Needs = {}, left = results, when = at) => {
  const verdict = judgeRun(needs(change), left);
  return nextState(state, { commit, at: when, url: "", verdict, needs: needs(change), results: left, history });
};

describe("what the run remembers", () => {
  it("keeps the last green commit through red runs, and the last good build of each kind", () => {
    const green = end(EMPTY, "one");
    expect(green).toMatchObject({ green: { commit: "one" }, image: { commit: "one" }, mac: null });
    const red = end(green, "two", { image: { result: "failure" } });
    expect(red).toMatchObject({ green: { commit: "one" }, image: { commit: "one" } });
    expect(red.runs.map(({ commit, ok: passed }) => [commit, passed])).toEqual([
      ["two", false],
      ["one", true],
    ]);
    // A machine that never answered leaves the times of its tests as they were, to split the next run by.
    const lost = end(green, "two", { linux: { result: "cancelled" } }, results.slice(1));
    expect(lost.seconds.linux).toEqual(green.seconds.linux);
    // A release of an older commit is recorded, but main doesn't go back to it.
    expect(end(red, "old").green).toMatchObject({ commit: "one" });
  });

  it("goes on from newer commits of main only", () => {
    // Main is 1, 2, 3, with a branch from 2 and one from 1 whose commit was green once.
    const before: Record<string, string[]> = { "2": ["1"], "3": ["1", "2"], branch: ["1", "2"], stray: ["1"] };
    const isBehind = (commit: string, other: string) => commit === other || before[other]?.includes(commit) === true;
    const over = (commit: string, green: string | null) => takesOver(commit, green, { main: "3", isBehind });
    expect([over("1", null), over("3", "2"), over("2", "2")]).toEqual([true, true, true]);
    expect([over("1", "2"), over("branch", "2"), over("branch", null)]).toEqual([false, false, false]);
    // A green commit that main doesn't have, after a rewrite say, must not hold main's state for good.
    expect(over("3", "stray")).toBe(true);
  });

  it("keeps one red spell until its newest red commit or a later one is green, and begins another after that", () => {
    const fails: Needs = { static: { result: "failure" } };
    const green = end(EMPTY, "one");
    const red = end(green, "two", fails, results, "first");
    expect(red.red).toMatchObject({ since: "first", first: "two", commit: "two" });
    const later = end(red, "three", fails, results, "second");
    expect(later.red).toMatchObject({ since: "first", first: "two", commit: "three" });
    // A release's runs of older commits neither end it, nor change what it is about.
    expect(end(later, "two").red).toEqual(later.red);
    expect(end(later, "two", fails).red).toEqual(later.red);
    const over = end(later, "three");
    expect([over.red, end(later, "four").red, end(over, "two", fails).red]).toEqual([null, null, null]);
    // The same commit can fail again the next day: that is another spell.
    expect(end(over, "three", fails, results, "third").red).toMatchObject({ since: "third", first: "three" });
  });

  it("calls a test unsteady when it failed and then passed on the same commit", () => {
    const failure = part("windows", 1, { failures: ["windows: src/a.test.ts (is right)"] });
    const red = end(EMPTY, "one", { windows: { result: "failure" } }, [...results.slice(0, 2), failure]);
    const passed = end(red, "one");
    expect(passed.runs[0]).toMatchObject({ ok: true, unsteady: ["src/a.test.ts"] });
    // A later run of that commit saw nothing fail.
    expect(end(passed, "one").runs[0]).toMatchObject({ ok: true, unsteady: [] });
  });
});

describe("the plan", () => {
  const now = new Date(at);
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
  const state: State = {
    ...EMPTY,
    image: { commit: "old", at: hoursAgo(2) },
    mac: { commit: "old", at: hoursAgo(2) },
  };
  const plan = (change: Partial<Parameters<typeof planRun>[0]>) =>
    planRun({
      commit: "new",
      event: "push",
      state,
      green: false,
      main: "new",
      now,
      changedSince: () => ["notes/x.md"],
      ...change,
    });

  it("runs a commit without a green run, and the slow builds only when they are due", () => {
    expect(plan({})).toMatchObject({ run: true, image: false, mac: false });
    expect(plan({ changedSince: () => ["apps/cortex/Dockerfile"] }).image).toBe(true);
    // What changed can't be told, so it may have been the image.
    expect(plan({ changedSince: () => null }).image).toBe(true);
    const day = { ...state, image: { commit: "old", at: hoursAgo(25) }, mac: { commit: "old", at: hoursAgo(25) } };
    expect(plan({ state: day })).toMatchObject({ image: true, mac: true });
    expect(plan({ state: EMPTY })).toMatchObject({ image: true, mac: true });
    expect(plan({ state: day, event: "release" })).toMatchObject({ run: true, image: true, mac: false });
    // Builds that are due start no run of their own.
    for (const event of ["push", "workflow_dispatch", "release"]) {
      expect(plan({ green: true, state: day, event })).toMatchObject({ run: false, image: false, mac: false });
    }
  });

  it("ends a merge's run that main has moved past, and no other", () => {
    expect(plan({ main: "newer" }).run).toBe(false);
    for (const event of ["workflow_dispatch", "release"]) expect(plan({ main: "newer", event }).run).toBe(true);
    // Where main is can't be told, so this may be its newest commit.
    expect(plan({ main: null }).run).toBe(true);
  });
});

describe("trying again", () => {
  const noMac: Needs = { mac: { result: "abandoned" } };
  const short = (state: State) => end(state, "four", noMac);
  const retries = (state: State, event = "push") => retriesRun(state, { commit: "four", event, main: "four" });

  it("starts main's run again twice when GitHub had no machine for a build", () => {
    const first = short(EMPTY);
    const second = short(first);
    const third = short(second);
    expect([first, second, third].map((state) => retries(state))).toEqual([true, true, false]);
    // A retry that lacks a machine too is tried again, and a release's run in between changes nothing.
    expect(retries(end(second, "old"), "retry")).toBe(true);
    // A green run in between starts the count again.
    expect(retries(short(end(third, "four")))).toBe(true);
  });

  it("leaves everything else alone", () => {
    expect(retries(end(EMPTY, "four"))).toBe(false);
    expect(retries(end(EMPTY, "four", { ...noMac, static: { result: "failure" } }))).toBe(false);
    // Nor does a shortage before it make a real failure one.
    expect(retries(end(short(EMPTY), "four", { static: { result: "failure" } }))).toBe(false);
    expect(retries(end(EMPTY, "four", { linux: { result: "abandoned" } }, results.slice(1)))).toBe(false);
    expect(retries(short(EMPTY), "release")).toBe(false);
    // Main has moved on, or this was a branch's run.
    expect(retriesRun(end(EMPTY, "three", noMac), { commit: "three", event: "push", main: "four" })).toBe(false);
  });

  it("looks again when the retry starts, as main can have moved since", () => {
    const plan = (state: State, change: Partial<Parameters<typeof planRun>[0]> = {}) =>
      planRun({
        commit: "four",
        event: "retry",
        retryOf: "four",
        state,
        green: false,
        main: "four",
        now: new Date(at),
        changedSince: () => [],
        ...change,
      });
    const once = short(EMPTY);
    expect(plan(once)).toMatchObject({ run: true, mac: true });
    // Main moved before the retry was started, so GitHub gave it the newer commit, which even failed by then.
    const failed = end(end(EMPTY, "three", noMac), "four", { static: { result: "failure" } });
    expect(plan(failed, { retryOf: "three" }).run).toBe(false);
    expect(plan(once, { retryOf: "three" }).run).toBe(false);
    // Main moved while the retry waited.
    expect(plan(once, { main: "five" }).run).toBe(false);
    // Another run of the commit failed for real meanwhile.
    expect(plan(end(once, "four", { static: { result: "failure" } })).run).toBe(false);
  });
});

it("goes by the newest full-run status that the workflow itself wrote", () => {
  const bot = { login: "github-actions[bot]" };
  const status = (state: string, context = STATUS, creator: { login: string } | null = bot) => ({
    state,
    context,
    creator,
  });
  expect(isGreen([status("success", "other"), status("success")])).toBe(true);
  expect(isGreen([status("failure"), status("success")])).toBe(false);
  expect(isGreen([status("success", STATUS, { login: "someone" })])).toBe(false);
  expect(isGreen([])).toBe(false);
});

it("lets a draft out only when it is of one commit, whose newest full run is green", () => {
  const sha = "a".repeat(40);
  const draft = { tagName: "v1.2.3", isDraft: true, isPrerelease: false, targetCommitish: sha };
  const why = (change: Partial<typeof draft>, tagged: string | null = null, green = true) =>
    notReady({ ...draft, ...change }, { tagged, isGreen: (commit) => green && commit === sha });
  expect([why({}), why({}, sha)]).toEqual([null, null]);
  expect(why({}, null, false)).toContain("isn't green");
  // What was green may not be what `main` is at once it is published.
  expect(why({ targetCommitish: "main" })).toContain("moves");
  expect(why({}, "b".repeat(40))).toContain("its tag is on");
  expect(why({ isDraft: false })).toContain("published");
});
