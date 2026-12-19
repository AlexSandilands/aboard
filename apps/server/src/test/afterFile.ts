import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect } from "vitest";
import { removeGitTemplate } from "./gitRepo.ts";

// Vitest setup: runs for every test file, so per-file cleanup of shared test helpers happens even though the files
// share one module graph per worker (`isolate: false` in vitest.config.ts).
afterAll(removeGitTemplate);

// A repository in the temp folder itself makes every temp folder of the run look like a checkout, which fails
// unrelated tests that need a plain folder. Fail the test that made it, by name, and take it away for the rest.
afterEach(() => {
  const stray = join(tmpdir(), ".git");
  if (!existsSync(stray)) return;
  rmSync(stray, { recursive: true, force: true });
  expect.fail(`${expect.getState().currentTestName ?? "This test"} left a repository at ${stray}`);
});
