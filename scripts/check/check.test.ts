import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { diff, type FileChange, parseDiff, ROOT, shiftLine } from "./git.ts";
import { isUnseenTest, pick } from "./pick.ts";
import { stepsFor } from "./steps.ts";
import { fetchCommit } from "./store.ts";
import { buildMap, packMap, type Recorded, unpackMap } from "./testMap.ts";
import { judge, split, vitest } from "./vitest.ts";

// What decides which tests a change runs. A mistake here is quiet: the tests that would have failed never start.

const scratch = mkdtempSync(join(tmpdir(), "check-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** git's own diff of two texts, as `pnpm check` reads it. */
function changeOf(before: string, after: string, path: string): FileChange {
  writeFileSync(join(scratch, "before"), before);
  writeFileSync(join(scratch, "after"), after);
  let text = "";
  try {
    execFileSync("git", ["diff", "--no-index", "-U0", "before", "after"], { cwd: scratch, encoding: "utf8" });
  } catch (error) {
    // git ends with 1 when the files differ.
    text = (error as { stdout: string }).stdout;
  }
  const [change] = parseDiff(text);
  return { path, oldPath: path, deleted: false, hunks: change?.hunks ?? [] };
}

describe("a line of an older version", () => {
  it("is found again where it is now, whatever was added, removed or changed around it", () => {
    let seed = 7;
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    for (let round = 0; round < 25; round++) {
      const before = Array.from({ length: 30 }, (_, i) => `line ${i} of round ${round}`);
      const after = before.flatMap((line) => {
        const what = random(8);
        return what === 0
          ? []
          : what === 1
            ? [`new ${random(1e6)}`, line]
            : what === 2
              ? [`changed ${random(1e6)}`]
              : [line];
      });
      const { hunks } = changeOf(`${before.join("\n")}\n`, `${after.join("\n")}\n`, "x.ts");
      const wrong = before.filter((line, i) => after.includes(line) && after[shiftLine(hunks, i + 1) - 1] !== line);
      expect(wrong).toEqual([]);
    }
  });
});

const SOURCE = `import { a } from "./a.ts";

/** How many. */
export const LIMIT = 5;

export interface Shape {
  name: string;
}

export function first(x: number) {
  const y = x + 1;
  return y;
}

export function second() {
  return LIMIT;
}
`;
const USER = `import { LIMIT } from "./source.ts";
export function user() {
  return LIMIT * 2;
}
`;
const FILES: Record<string, string> = {
  "apps/server/src/source.ts": SOURCE,
  "apps/server/src/user.ts": USER,
  "apps/server/src/config.json": "{}",
  "apps/server/src/first.test.ts": "",
  "apps/server/src/second.test.ts": "",
  "apps/server/src/user.test.ts": "",
  "apps/server/src/reads.test.ts": "",
  "apps/server/src/wide.test.ts": "",
  "apps/server/src/source.test.ts": "",
  "apps/web/src/alone.test.ts": "",
  "notes/some.md": "",
};
const ran = (file: string, functions: Recorded["functions"], reads: string[] = []): Recorded => ({
  file: `${file}.test.ts`,
  reads,
  functions: Object.fromEntries(Object.entries(functions).map(([name, at]) => [`apps/server/src/${name}.ts`, at])),
});
const FIRST: [number, number] = [10, 13];
const SECOND: [number, number] = [15, 17];
const map = unpackMap(
  packMap(
    buildMap(
      [
        ran("apps/server/src/first", { source: [FIRST] }),
        ran("apps/server/src/second", { source: [SECOND] }),
        ran("apps/server/src/user", { user: [[2, 4]] }),
        ran("apps/server/src/reads", {}, ["apps/server/src/config.json", "notes"]),
        ran("apps/server/src/wide", { source: [FIRST, SECOND], user: [[2, 4]] }),
        ran("apps/server/src/source", {}),
        ran("apps/web/src/alone", {}),
      ],
      { "apps/server/src/wide.test.ts": 30 },
      { commit: "c", at: "2027-01-01T00:00:00.000Z" },
    ),
  ),
);

/** The tests picked for a change, leaving out the key tests that any change to the server gets. */
function picked(change: FileChange | FileChange[], now: Record<string, string> = {}, moved: FileChange[] = []) {
  const files = { ...FILES, ...now };
  const changes = [change].flat();
  const found = pick({
    map,
    changes,
    mapToBase: moved,
    // Where no commit came between, the map's files and the files now differ by the change itself.
    mapToNow: moved.length > 0 ? moved.map(({ path }) => changeOf(FILES[path]!, files[path]!, path)) : changes,
    files: Object.keys(files),
    read: (path) => files[path]!,
  });
  if (found.all) return found.all;
  return [...found.tests]
    .filter(([, why]) => !why.includes("key test"))
    .map(([file]) => file.replace(/^apps\/\w+\/src\/(.*)\.test\.ts$/, "$1"))
    .sort();
}
const edit = (from: string, to: string, text = SOURCE) => {
  const after = text.replace(from, to);
  expect(after).not.toBe(text);
  return [changeOf(text, after, "apps/server/src/source.ts"), { "apps/server/src/source.ts": after }] as const;
};

describe("the tests of a change", () => {
  it.each<[string, readonly [FileChange, Record<string, string>], string[]]>([
    ["a line of a function", edit("x + 1", "x + 2"), ["first", "source", "wide"]],
    ["a line added to a function", edit("  return y;", "  void 0;\n  return y;"), ["first", "source", "wide"]],
    ["a line taken out of a function", edit("  const y = x + 1;\n", ""), ["first", "source", "wide"]],
    ["a constant, by the functions that use it", edit("= 5", "= 6"), ["second", "source", "user", "wide"]],
    ["a type, which has no effect", edit("name: string", "name: number"), ["source"]],
    ["a comment", edit("How many.", "How many there are."), ["source"]],
    ["imports alone, by all that runs the file", edit('"./a.ts"', '"./b.ts"'), ["first", "second", "source", "wide"]],
  ])("finds those of %s", (_what, [change, now], expected) => {
    expect(picked(change, now)).toEqual(expected);
  });

  it("follows the lines through the commits since the map was recorded", () => {
    // Main got ten lines at the top of the file, and the branch then changed `second`.
    const base = `${"// added on main\n".repeat(10)}${SOURCE}`;
    const moved = changeOf(SOURCE, base, "apps/server/src/source.ts");
    const [change, now] = edit("return LIMIT;", "return 1;", base);
    expect(picked(change, now, [moved])).toEqual(["second", "source", "wide"]);
  });

  it("sees what was taken out from under a type, by what it was part of", () => {
    const list = "= [\n  1,\n  2,\n];";
    const text = SOURCE.replace(/\/\*\* How many.*\nexport const LIMIT = 5;\n\n/, "").replace(
      "  name: string;\n}\n",
      `$&export const LIMIT ${list}\n`,
    );
    const moved = changeOf(SOURCE, text, "apps/server/src/source.ts");
    const users = ["second", "source", "user", "wide"];
    for (const [from, to] of [
      ["  1,\n", ""],
      [`export const LIMIT ${list}\n`, ""],
      [list, "= [\n  2,\n];"],
    ]) {
      const [change, now] = edit(from!, to!, text);
      expect(picked(change, now, [moved])).toEqual(users);
    }
  });

  it("sees code added below a comment that was reworded with it", () => {
    const base = SOURCE.replace("= 5;", "= [\n  // The first.\n];");
    const moved = changeOf(SOURCE, base, "apps/server/src/source.ts");
    const [change, now] = edit("  // The first.", "  // The only one.\n  5,", base);
    expect(picked(change, now, [moved])).toEqual(["second", "source", "user", "wide"]);
  });

  it("finds those of a file that was deleted, renamed, or read at runtime", () => {
    const path = "apps/server/src/source.ts";
    const lines = SOURCE.trimEnd().split("\n");
    const all = { oldStart: 1, oldCount: lines.length, newStart: 0, newCount: 0, removed: lines, added: [] };
    const gone = { path, oldPath: path, deleted: true, hunks: [all] };
    expect(picked(gone)).toEqual(["first", "second", "source", "user", "wide"]);
    const renamed = { path: "apps/server/src/other.ts", oldPath: path, deleted: false, hunks: [] };
    expect(picked(renamed, { "apps/server/src/other.ts": SOURCE })).toEqual(["first", "second", "source", "wide"]);
    const config = "apps/server/src/config.json";
    expect(picked({ path: config, oldPath: config, deleted: false, hunks: [] })).toEqual(["reads"]);
    // A folder that a test lists got another file.
    expect(picked({ path: "notes/new.md", oldPath: null, deleted: false, hunks: [] }, { "notes/new.md": "" })).toEqual([
      "reads",
    ]);
    expect(picked({ path: "notes/some.md", oldPath: "notes/some.md", deleted: false, hunks: [] })).toEqual([]);
    // Started as a process, so the map knows nothing of it.
    const alarm = "scripts/full-run/alarm.cjs";
    const beside = { [alarm]: "", "scripts/full-run/alarm.test.ts": "" };
    expect(picked({ path: alarm, oldPath: alarm, deleted: false, hunks: [] }, beside)).toEqual([
      "scripts/full-run/alarm.test.ts",
    ]);
  });

  it("always runs a test that the map doesn't know, and every test when the ground under them changes", () => {
    const [change, now] = edit("x + 1", "x + 2");
    const fresh = { ...now, "apps/cli/src/fresh.test.ts": "" };
    expect(picked(change, fresh)).toContain("fresh");
    expect(picked({ path: "pnpm-lock.yaml", oldPath: "pnpm-lock.yaml", deleted: false, hunks: [] })).toBe(
      "pnpm-lock.yaml changed",
    );
  });

  it("runs six tests for a changed function, however quick the others are", () => {
    const names = Array.from({ length: 10 }, (_, i) => `apps/server/src/other/t${i}`);
    const many = names.map((name) => ran(name, { source: [FIRST] }));
    const [change, now] = edit("x + 1", "x + 2");
    const files: Record<string, string> = {
      ...FILES,
      ...now,
      ...Object.fromEntries(names.map((name) => [`${name}.test.ts`, ""])),
    };
    const { tests } = pick({
      map: buildMap(many, {}, { commit: "c", at: "" }),
      changes: [change],
      mapToBase: [],
      mapToNow: [change],
      files: Object.keys(files),
      read: (path) => files[path]!,
    });
    expect(names.filter((name) => tests.has(`${name}.test.ts`))).toHaveLength(6);
  });

  it("prefers the test written for a function, then quick and narrow ones, when many run it", () => {
    const many = Array.from({ length: 20 }, (_, i) =>
      ran(`apps/server/src/other/t${i}`, { source: [FIRST], user: [[2, 2 + i]] }),
    );
    const own = ran("apps/server/src/source", { source: [FIRST], user: [[2, 99]] });
    const big = buildMap([...many, own], { "apps/server/src/other/t0.test.ts": 40 }, { commit: "c", at: "" });
    const best = big.files["apps/server/src/source.ts"]!.functions[0]![2].map((id) => big.tests[id]!.file);
    expect(best[0]).toBe("apps/server/src/source.test.ts");
    expect(best).not.toContain("apps/server/src/other/t0.test.ts");
  });
});

describe("a run of tests", () => {
  const passed = (file: string) => ({
    name: join(ROOT, file),
    status: "passed",
    startTime: 0,
    endTime: 1,
    assertionResults: [],
  });

  it("isn't trusted when a file it was given didn't run, or anything went wrong besides its tests", () => {
    const report = { success: true, numTotalTests: 1, testResults: [passed("a.test.ts")] };
    expect(judge(["a.test.ts"], report, 0).problem).toBeUndefined();
    expect(judge(["a.test.ts", "b.test.ts"], report, 0).problem).toContain("b.test.ts");
    expect(judge(["a.test.ts"], { ...report, success: false }, 0).problem).toContain("names no test");
    // A failed test may pass when it runs again: what went wrong beside it must not go with it.
    const failed = { ...report, success: false, testResults: [{ ...passed("a.test.ts"), status: "failed" }] };
    expect(judge(["a.test.ts"], failed, 0).problem).toBeUndefined();
    expect(judge(["a.test.ts"], failed, 1).problem).toContain("outside the tests");
  });

  it("gets an exit code from Vitest that no failed test sets, and everything else does", async () => {
    const reporter = join(ROOT, "scripts/check/exitCodeReporter.ts").replaceAll("\\", "/");
    const fails = `it("fails", () => expect(1).toBe(2));`;
    const code = async (name: string, test: string, teardown = "") => {
      const root = join(scratch, name);
      mkdirSync(root);
      writeFileSync(join(root, "a.test.ts"), test);
      writeFileSync(join(root, "setup.ts"), `export default () => () => { ${teardown} };`);
      writeFileSync(
        join(root, "vitest.config.ts"),
        `export default { test: { globals: true, globalSetup: "./setup.ts" } };`,
      );
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
      const child = spawn(process.execPath, [vitest(), "run", "--root", root, `--reporter=${reporter}`], { env });
      return new Promise<number | null>((resolve) => child.on("close", resolve));
    };
    const codes = await Promise.all([
      code("failed", fails),
      code("closing", fails, `throw new Error("x");`),
      code(
        "between",
        `${fails} it("leaves", () => { setTimeout(() => { throw new Error("x"); }); }); it("waits", () => new Promise((r) => setTimeout(r, 50)));`,
      ),
    ]);
    expect(codes).toEqual([0, 1, 1]);
  }, 60_000);

  it("gives every file to exactly one machine, and the heaviest to different ones", () => {
    const files = diff("HEAD", "HEAD").map(({ path }) => path);
    expect(files).toEqual([]);
    const tests = ["check/check.test.ts", "full-run/full-run.test.ts", "build-site.test.ts"].map((f) => `scripts/${f}`);
    const parts = split(tests, 2, { [tests[0]!]: 50, [tests[1]!]: 40, [tests[2]!]: 1 });
    expect(parts.flat().sort()).toEqual(tests.toSorted());
    expect(parts.find((part) => part.includes(tests[0]!))).not.toContain(tests[1]);
  });
});

it("refuses a test file that no run would see", () => {
  const seen = ["a.test.ts", "b.test.tsx", "testing.ts", "spec.ts", "x.test.md"];
  const unseen = ["a.spec.ts", "b.spec.tsx", "c.test.js", "d.test.mts", "e.spec.cjs"];
  expect([...seen, ...unseen].filter(isUnseenTest)).toEqual(unseen);
});

it("never gives a shell the name of a file", () => {
  const changed = ["apps/web/src/a b.ts", "apps/web/src/$(x)&calc.ts"];
  const steps = stepsFor({ changed, ci: false }, () => true);
  const named = steps.filter(({ command }) => command.some((part) => part.includes("calc")));
  expect(named.map(({ command }) => command[0])).toEqual(["node"]);
  expect(named[0]!.command).toEqual(expect.arrayContaining(changed));
});

it("fetches the map's commit without cutting a full clone's history short", () => {
  const origin = join(scratch, "origin");
  const clone = join(scratch, "clone");
  const shallow = join(scratch, "shallow");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
  const commit = (message: string) => {
    git(origin, "commit", "-q", "--allow-empty", "-m", message);
    return git(origin, "rev-parse", "HEAD").trim();
  };
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  commit("one");
  const url = pathToFileURL(origin).href;
  git(scratch, "clone", "-q", url, clone);
  commit("two");
  git(scratch, "clone", "-q", "--depth=1", url, shallow);
  const newest = commit("three");
  for (const [folder, history] of [
    [clone, "3"],
    [shallow, "1"],
  ] as const) {
    expect(fetchCommit(newest, folder)).toBe(true);
    expect(git(folder, "rev-list", "--count", newest).trim()).toBe(history);
  }
  expect(git(clone, "rev-parse", "--is-shallow-repository").trim()).toBe("false");
  expect(fetchCommit("0".repeat(40), clone)).toBe(false);
});
