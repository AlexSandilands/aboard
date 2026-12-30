import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const vitest = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
const config = fileURLToPath(new URL("afterFile/vitest.config.ts", import.meta.url));

interface Report {
  testResults: { assertionResults: { title: string; status: string }[] }[];
}

let out = "";
afterEach(() => rmSync(out, { recursive: true, force: true }));

// Runs the cases in `afterFile/` in a vitest of their own, one after the other in one worker.
it("keeps what a file mocked or stubbed from the next file of its worker", { timeout: 60_000 }, () => {
  out = mkdtempSync(join(tmpdir(), "after-file-"));
  // This worker's own vitest variables would tell the inner run it is already inside one.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
  const args = [vitest, "run", "--config", config, "--reporter=json", `--outputFile=${join(out, "report.json")}`];
  spawnSync(process.execPath, args, { cwd: dirname(config), env });
  const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as Report;
  const results = report.testResults.flatMap((file) => file.assertionResults.map((test) => [test.title, test.status]));
  expect(results).toEqual([
    ["loads modules with a window", "passed"],
    ["gets modules loaded without one", "passed"],
    ["gets a query cache that keeps what nothing uses", "passed"],
    ["is skipped", "skipped"],
    ["gets the real module after a file that mocked it", "passed"],
  ]);
});
