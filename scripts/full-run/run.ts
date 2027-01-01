/**
 * Runs one part of the full run's tests and leaves what came of it for the verdict:
 *
 *   node scripts/full-run/run.ts <plan.json> <linux|windows> <part> <folder>
 *
 * A file that fails runs once more, by itself in a fresh process. If it passes then, the run goes on, and the file is
 * reported as unsteady, so that it can't hide.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runTests } from "../check/vitest.ts";

/** More failing files than this are no matter of luck, and running them all again would only take longer. */
const MOST_RERUN = 10;

export interface PartResult {
  system: "linux" | "windows";
  part: number;
  seconds: Record<string, number>;
  tests: number;
  failures: string[];
  unsteady: string[];
}

const [planFile, system, number, folder] = process.argv.slice(2);
if (!planFile || (system !== "linux" && system !== "windows") || !number || !folder) {
  throw new Error("Usage: node scripts/full-run/run.ts <plan.json> <linux|windows> <part> <folder>");
}
const part = Number(number);
const plan = JSON.parse(readFileSync(planFile, "utf8")) as Record<"linux" | "windows", string[][]>;
const files = plan[system][part - 1];
if (!files?.length) throw new Error(`The plan has no part ${number} for ${system}`);

mkdirSync(folder, { recursive: true });
// The test map is recorded on Linux, where pull requests use it.
const recorded = resolve(folder, "recorded");
const first = await runTests(files, system === "linux" ? { RECORD_TESTS_TO: recorded } : {});
const failures: string[] = first.problem ? [`${system}: ${first.problem}`] : [];
// The recorder clears its raw notes once they are in the map. Vitest's exit code says that it failed, but a failed test
// gives the same one.
if (existsSync(recorded) && readdirSync(recorded).some((name) => name.startsWith("raw-")))
  failures.push(`${system}: the test map wasn't recorded, above`);
const unsteady: string[] = [];
const describe = ({ file, names }: { file: string; names: string[] }) =>
  `${system}: ${file}${names.length > 0 ? ` (${names.join("; ")})` : ""}`;

if (first.failed.length > MOST_RERUN) failures.push(...first.failed.map(describe));
else {
  for (const failed of first.failed) {
    console.log(`\n${failed.file} failed. Once more, by itself:`);
    const again = await runTests([failed.file]);
    if (again.problem || again.failed.length > 0) failures.push(describe(failed));
    else {
      unsteady.push(failed.file);
      console.log(`::warning file=${failed.file}::Unsteady: it failed, then passed. ${failed.names.join("; ")}`);
    }
  }
}

const result: PartResult = { system, part, seconds: first.seconds, tests: first.tests, failures, unsteady };
writeFileSync(join(folder, "result.json"), JSON.stringify(result));
for (const failure of failures) console.log(`✗ ${failure}`);
process.exitCode = failures.length > 0 ? 1 : 0;
