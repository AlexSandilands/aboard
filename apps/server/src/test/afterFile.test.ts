import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PROCESS_TEST_TIMEOUT } from "./timeouts.ts";

const vitest = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
const config = fileURLToPath(new URL("afterFile/vitest.config.ts", import.meta.url));

interface Seen {
  test: string;
  worker: string;
  stray: boolean;
}

interface Run {
  failed: { name: string; message: string }[];
  seen: Seen[];
  output: string;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs the cases in `afterFile/` whose names match `only`, with this many workers, in a vitest of their own, as the server suite would. */
function run(workers: number, only: string[]): Run {
  const out = mkdtempSync(join(tmpdir(), "after-file-"));
  dirs.push(out);
  // This worker's own vitest variables would tell the inner run it is already inside one.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
  const result = spawnSync(
    process.execPath,
    [
      vitest,
      "run",
      "--config",
      config,
      `--maxWorkers=${workers}`,
      "--reporter=json",
      `--outputFile=${join(out, "report.json")}`,
      ...only,
    ],
    { cwd: dirname(config), env: { ...env, AFTER_FILE_SEEN: join(out, "seen.jsonl") }, encoding: "utf8" },
  );
  const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as {
    testResults: { assertionResults: { title: string; status: string; failureMessages: string[] }[] }[];
  };
  const failed = report.testResults
    .flatMap((file) => file.assertionResults)
    .filter((test) => test.status === "failed")
    .map((test) => ({ name: test.title, message: test.failureMessages.join("\n") }));
  const seen = readFileSync(join(out, "seen.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Seen);
  return { failed, seen, output: `${result.stdout}${result.stderr}` };
}

const worker = (seen: Seen[], test: string) => seen.find((line) => line.test === test)?.worker;

// The cases: `mock-*` take turns between a file that mocks `greeting.ts` and one that needs the real one.
describe("a file's mocks", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("do not reach the next file of its worker", () => {
    const { failed, seen } = run(1, ["mock-"]);
    const tests = ["follows a skipped file that mocks", "gets its mock", "follows a file that mocks"];
    expect(seen.map((line) => line.test)).toEqual(tests);
    expect(new Set(seen.map((line) => line.worker)).size).toBe(1);
    expect(failed).toEqual([]);
  });
});

const STRAY_CASES = ["a-stray", "b-innocent"];

// The cases: `a-stray` makes a repository in its temp folder in its first test, then runs a second test; `b-innocent`
// runs one test. Only the first may fail, and the run fails once at teardown.
describe("a stray repository in a worker's temp folder", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("fails only the test that made it when the worker goes on to the next file", () => {
    const { failed, seen, output } = run(1, STRAY_CASES);
    expect(worker(seen, "runs in another file")).toBe(worker(seen, "makes a repository"));
    expect(failed).toEqual([{ name: "makes a repository", message: expect.stringMatching(/left a repository at/) }]);
    // Neither later test saw the repository: the worker moved to a fresh folder.
    expect(seen.filter((line) => line.stray)).toEqual([]);
    expect(output).toMatch(/A test made a repository in the run's temp folder/);
  });

  it("fails only the test that made it when another worker runs beside it", () => {
    const { failed, seen, output } = run(2, STRAY_CASES);
    expect(worker(seen, "runs in another file")).not.toBe(worker(seen, "makes a repository"));
    expect(failed).toEqual([{ name: "makes a repository", message: expect.stringMatching(/left a repository at/) }]);
    expect(seen.filter((line) => line.stray)).toEqual([]);
    expect(output).toMatch(/A test made a repository in the run's temp folder/);
  });
});
