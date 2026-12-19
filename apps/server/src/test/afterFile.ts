import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, expect, inject } from "vitest";
import { removeGitTemplate } from "./gitRepo.ts";

// Vitest setup: runs for every test file, so per-file cleanup of shared test helpers happens even though the files
// share one module graph per worker (`isolate: false` in vitest.config.ts).
afterAll(removeGitTemplate);

// Each worker makes its temp folders in a folder of its own under the run's (`tempRoot.ts`), so what one test leaves
// there is seen by the next test of that worker only, never by a test running beside it in another.
const workerTemp = join(inject("tempRoot"), `w${process.env.VITEST_POOL_ID ?? "0"}`);
mkdirSync(workerTemp, { recursive: true });
// tmpdir() reads TMPDIR on POSIX and TEMP or TMP on Windows.
process.env.TMPDIR = process.env.TEMP = process.env.TMP = workerTemp;

// A repository in the worker's temp folder makes every temp folder after it look like a checkout, which fails
// unrelated tests that need a plain folder. Fail the test that made it, by name, once; the run's teardown fails too and
// removes the run's folder with it. Nothing is deleted here: `tmpdir()` follows whatever a test set TMPDIR to.
const stray = join(workerTemp, ".git");
let told = false;
afterEach(() => {
  if (told || !existsSync(stray)) return;
  told = true;
  expect.fail(`${expect.getState().currentTestName ?? "This test"} left a repository at ${stray}`);
});
