import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, expect, inject } from "vitest";
import { removeGitTemplate } from "./gitRepo.ts";

// Vitest setup: runs for every test file, so per-file cleanup of shared test helpers happens even though the files
// share one module graph per worker (`isolate: false` in vitest.config.ts).
afterAll(removeGitTemplate);

// A repository in the temp folder itself makes every temp folder of the run look like a checkout, which fails
// unrelated tests that need a plain folder. Fail the test that made it, by name, once: the run's teardown fails too and
// removes the folder with everything in it. Only the run's own folder, from the global setup, is looked at, and nothing
// is deleted here: `tmpdir()` follows whatever a test set TMPDIR to, which may be anywhere.
const stray = join(inject("tempRoot"), ".git");
let told = false;
afterEach(() => {
  if (told || !existsSync(stray)) return;
  told = true;
  expect.fail(`${expect.getState().currentTestName ?? "This test"} left a repository at ${stray}`);
});
