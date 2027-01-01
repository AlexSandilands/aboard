/**
 * The checks a change can affect, which is what to run before you push and what a pull request runs
 * (docs/features/checks.md). First everything that only reads the code, all at once; then, if that passes, the tests
 * that run what changed.
 *
 *   pnpm check               what this branch changes, uncommitted work included
 *   pnpm check --all         everything, as the full run on main does
 *   pnpm check --static      everything that only reads the code, and the builds: no tests
 *   pnpm check --plan        print which tests it would run, and why
 *   pnpm check --base <ref>  compare with another commit than where the branch left origin's default branch
 *
 * For CI: `--ci <file>` writes the tests to `<file>` in parts when they are too many for one machine, and
 * `--part <file> <n>` runs one of them.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { diff, type FileChange, git, ROOT, tryGit, untracked } from "./check/git.ts";
import { isTest, isUnseenTest, pick, type Picked } from "./check/pick.ts";
import { ALSO_RUN, KEY_TESTS_FOR, RUN_ALL } from "./check/rules.ts";
import { runSteps, stepsFor } from "./check/steps.ts";
import { loadMap } from "./check/store.ts";
import { runTests, split, weigh } from "./check/vitest.ts";

/** Above this many seconds of tests, CI splits them over machines; each part then pays for its own start. */
const ONE_MACHINE_SECONDS = 75;
const PART_SECONDS = 50;
const MOST_PARTS = 4;

const say = (line = "") => console.log(line);

function allFiles(): string[] {
  return git("ls-files", "--cached", "--others", "--exclude-standard", "-z")
    .split("\0")
    .filter((path) => path && existsSync(join(ROOT, path)));
}

/** Where the branch began: the first parent of the merge GitHub checks out for a pull request, else its fork point. */
function findBase(given: string | undefined): string {
  if (given) return git("rev-parse", "--verify", `${given}^{commit}`).trim();
  if (process.env.GITHUB_EVENT_NAME === "pull_request") return git("rev-parse", "HEAD^1").trim();
  const target = tryGit("rev-parse", "--abbrev-ref", "origin/HEAD")?.trim() || "origin/main";
  return git("merge-base", "HEAD", target).trim();
}

function choose(files: string[], changes: FileChange[], base: string): Picked & { seconds: Record<string, number> } {
  const map = loadMap();
  if ("missing" in map) return { all: map.missing, tests: new Map(), seconds: {} };
  const seconds = Object.fromEntries(map.tests.map((test) => [test.file, test.seconds]));
  const picked = pick({
    map,
    changes,
    mapToBase: diff(map.commit, base),
    mapToNow: diff(map.commit),
    files,
    read: (path) => readFileSync(join(ROOT, path), "utf8"),
  });
  return { ...picked, seconds };
}

/** A rule for a path that is gone guards nothing, and nobody would notice. */
function staleRules(files: string[]): string[] {
  const places = [...RUN_ALL, ...KEY_TESTS_FOR, ...ALSO_RUN.flatMap(({ changed, tests }) => [...changed, ...tests])];
  return places.filter(
    (place) => !files.some((file) => (place.endsWith("/") ? file.startsWith(place) : file === place)),
  );
}

/** Leaves the tests for other machines: the files of each part, and the numbers of the parts as the step's output. */
function handOver(file: string, parts: string[][]): void {
  writeFileSync(file, JSON.stringify(parts));
  const numbers = JSON.stringify(parts.map((_, i) => i + 1));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `parts=${numbers}\n`);
}

async function testAndReport(files: string[]): Promise<boolean> {
  const began = performance.now();
  const ran = await runTests(files);
  const took = ((performance.now() - began) / 1000).toFixed(0);
  if (ran.problem) say(`✗ ${ran.problem}`);
  for (const { file, names } of ran.failed) say(`✗ ${file}${names.map((name) => `\n    ${name}`).join("")}`);
  const ok = !ran.problem && ran.failed.length === 0;
  say(`${ok ? "✓" : "✗"} ${ran.tests} tests in ${files.length} files, ${took} s`);
  return ok;
}

async function main(): Promise<boolean> {
  const { values, positionals } = parseArgs({
    // pnpm may pass its `--` separator through.
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      all: { type: "boolean", default: false },
      static: { type: "boolean", default: false },
      plan: { type: "boolean", default: false },
      base: { type: "string" },
      ci: { type: "string" },
      part: { type: "string" },
    },
    allowPositionals: true,
  });
  if (values.part) {
    const parts = JSON.parse(readFileSync(values.part, "utf8")) as string[][];
    const files = parts[Number(positionals[0]) - 1];
    if (!files?.length) throw new Error(`${values.part} has no part ${positionals[0] ?? "(none given)"}`);
    return testAndReport(files);
  }
  if (positionals.length > 0)
    throw new Error(`Unknown: ${positionals.join(" ")}. The top of scripts/check.ts has the options.`);

  const files = allFiles();
  const stale = staleRules(files);
  if (stale.length > 0) {
    say(`✗ scripts/check/rules.ts names what no longer exists: ${stale.join(", ")}`);
    return false;
  }

  const unseen = files.filter(isUnseenTest);
  if (unseen.length > 0) {
    say(`✗ A test file is called x.test.ts or x.test.tsx. No check or full run would see these: ${unseen.join(", ")}`);
    return false;
  }

  const base = values.all || values.static ? null : findBase(values.base);
  const changes = base ? [...diff(base), ...untracked()] : [];
  const changed = base ? [...new Set(changes.flatMap(({ path, oldPath }) => [path, oldPath ?? path]))] : null;
  if (changed?.length === 0) {
    say("Nothing changed, so there is nothing to check.");
    if (values.ci !== undefined) handOver(values.ci, []);
    return true;
  }

  if (!values.plan) {
    if (changed) say(`${changed.length} changed ${changed.length === 1 ? "file" : "files"} since ${base!.slice(0, 9)}`);
    const steps = stepsFor({ changed, ci: values.ci !== undefined || !base }, (path) => existsSync(join(ROOT, path)));
    const passed = await runSteps(steps, ({ step, ok, seconds, output }) => {
      say(`${ok ? "✓" : "✗"} ${step.name}, ${seconds.toFixed(1)} s`);
      if (!ok) say(`${output.trim()}\n`);
    });
    if (!passed) {
      say("The tests wait until these pass.");
      return false;
    }
    if (values.static) return true;
  }

  const everyTest = files.filter(isTest);
  const chosen = base ? choose(files, changes, base) : { all: "--all", tests: new Map<string, string>(), seconds: {} };
  const tests = chosen.all ? everyTest : [...chosen.tests.keys()];
  say(
    chosen.all
      ? `All ${tests.length} test files: ${chosen.all}`
      : `${tests.length} of ${everyTest.length} test files can see this change`,
  );
  if (values.plan) {
    for (const [test, why] of [...chosen.tests].sort(([a], [b]) => a.localeCompare(b))) say(`  ${test}: ${why}`);
    return true;
  }

  if (values.ci !== undefined) {
    const total = weigh(tests, chosen.seconds).reduce((sum, { weight }) => sum + weight, 0) / availableParallelism();
    const count = total > ONE_MACHINE_SECONDS ? Math.min(MOST_PARTS, Math.ceil(total / PART_SECONDS)) : 0;
    const parts = count ? split(tests, count, chosen.seconds) : [];
    handOver(values.ci, parts);
    if (parts.length > 0) {
      say(`About ${total.toFixed(0)} s on one machine, so ${parts.length} machines share them.`);
      return true;
    }
  }
  return tests.length === 0 || testAndReport(tests);
}

process.exitCode = (await main()) ? 0 : 1;
