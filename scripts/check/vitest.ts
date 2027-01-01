import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { ROOT } from "./git.ts";

export interface Ran {
  /** Seconds each file's tests took. */
  seconds: Record<string, number>;
  tests: number;
  failed: { file: string; names: string[] }[];
  /** Why the run can't be trusted, whatever its tests said. */
  problem?: string;
}

interface Report {
  success: boolean;
  numTotalTests: number;
  testResults: {
    name: string;
    status: string;
    message?: string;
    startTime: number;
    endTime: number;
    assertionResults: { fullName: string; status: string }[];
  }[];
}

/** Looked up when it is needed: the full run plans and splits with nothing installed. */
export const vitest = () => join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");

/** Runs the given test files in one Vitest run, and makes sure that each of them did run. */
export async function runTests(files: string[], env: Record<string, string> = {}): Promise<Ran> {
  if (files.length === 0) return { seconds: {}, tests: 0, failed: [] };
  const folder = mkdtempSync(join(tmpdir(), "check-"));
  const output = join(folder, "report.json");
  try {
    // As in CI, where a snapshot that nothing reads any more fails.
    const args = [
      "run",
      ...files,
      "--update=none",
      "--reporter=default",
      "--reporter=json",
      "--reporter=./scripts/check/exitCodeReporter.ts",
      `--outputFile.json=${output}`,
    ];
    const code = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, [vitest(), ...args], {
        cwd: ROOT,
        stdio: "inherit",
        env: { ...process.env, ...env },
      });
      child.on("error", reject);
      child.on("close", (exit, signal) => resolve(signal ? 1 : (exit ?? 1)));
    });
    let report: Report;
    try {
      report = JSON.parse(readFileSync(output, "utf8")) as Report;
    } catch {
      return { seconds: {}, tests: 0, failed: [], problem: `Vitest ended with ${code} and left no report` };
    }
    return judge(files, report, code);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** `code` is Vitest's own, and never that of a failed test (exitCodeReporter.ts). */
export function judge(files: string[], report: Report, code: number): Ran {
  const results = report.testResults.map((result) => ({
    ...result,
    file: relative(ROOT, result.name).split(sep).join("/"),
  }));
  const failed = results
    .filter(({ status }) => status !== "passed")
    .map(({ file, message, assertionResults }) => {
      const names = assertionResults.filter(({ status }) => status === "failed").map(({ fullName }) => fullName);
      // A file can fail with none of its tests: it didn't load, or has snapshots that nothing reads.
      const why = message?.split("\n")[0];
      return { file, names: names.length === 0 && why ? [why] : names };
    });
  const ran = new Set(results.map(({ file }) => file));
  const missing = files.filter((file) => !ran.has(file));
  const problem =
    missing.length > 0
      ? `Vitest didn't run ${missing.join(", ")}`
      : code !== 0
        ? `Vitest ended with ${code}: an error outside the tests, above`
        : !report.success && failed.length === 0
          ? "Vitest calls the run failed, and names no test that did"
          : undefined;
  return {
    seconds: Object.fromEntries(
      results.map(({ file, startTime, endTime }) => [file, Math.max(0, endTime - startTime) / 1000]),
    ),
    tests: report.numTotalTests,
    failed,
    ...(problem && { problem }),
  };
}

/** What a file costs besides its tests: its imports, mostly. */
const START_SECONDS = 0.4;

/** What each file will take. One that the map has no time for is judged by its size, as a slow one is a long one. */
export function weigh(files: string[], seconds: Record<string, number>): { file: string; weight: number }[] {
  return files.map((file) => ({
    file,
    weight: START_SECONDS + (seconds[file] ?? statSync(join(ROOT, file)).size / 20_000),
  }));
}

/** Splits files so that every part takes about as long: the heaviest first, each to the part with the least so far. */
export function split(files: string[], count: number, seconds: Record<string, number>): string[][] {
  const parts = Array.from({ length: count }, () => ({ total: 0, files: [] as string[] }));
  const weighed = weigh(files, seconds).sort((a, b) => b.weight - a.weight || (a.file < b.file ? -1 : 1));
  for (const { file, weight } of weighed) {
    const least = parts.reduce((a, b) => (b.total < a.total ? b : a));
    least.total += weight;
    least.files.push(file);
  }
  return parts.map((part) => part.files).filter((part) => part.length > 0);
}
