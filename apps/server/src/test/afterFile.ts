import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, expect, inject, vi } from "vitest";
import { removeGitTemplate } from "./gitRepo.ts";

// Vitest setup: runs for every test file, so per-file cleanup of shared test helpers happens even though the files
// share one module graph per worker (`isolate: false` in vitest.config.ts).
afterAll(removeGitTemplate);

// A file's mocks must not reach the next one. Between files vitest forgets only the mocked modules themselves: those
// that imported them would keep the mock. So a file that mocked something also leaves no module behind. This is done
// where vitest clears its mocks, since a file whose tests are all skipped runs no `afterAll`. The mocker isn't in
// vitest's types: afterFile.test.ts fails if an upgrade moves it.
interface Mocker {
  registries: Map<string, { keys(): Iterable<string> }>;
  reset(): void;
  resetsModules?: boolean;
}
const { __vitest_mocker__: mocker } = globalThis as typeof globalThis & { __vitest_mocker__: Mocker };
// Once per worker: this file runs again for each test file.
if (!mocker.resetsModules) {
  mocker.resetsModules = true;
  const reset = mocker.reset.bind(mocker);
  mocker.reset = () => {
    // Every file that imports gets a registry, so only an entry in one says it mocked something.
    if ([...mocker.registries.values()].some((registry) => [...registry.keys()].length > 0)) vi.resetModules();
    reset();
  };
}

// Each worker makes its temp folders in a folder of its own under the run's (`tempRoot.ts`), so what one test leaves
// there is seen by the next test of that worker only, never by a test running beside it in another. The folder is
// kept on `globalThis` because this file runs again for each test file of the worker, and a later file must go on in
// the folder the earlier one moved to.
const root = inject("tempRoot");
const worker = `w${process.env.VITEST_POOL_ID ?? "0"}`;
const STATE = Symbol.for("test.afterFile");
const scope = globalThis as typeof globalThis & { [STATE]?: { folder: string } };
const state = (scope[STATE] ??= { folder: join(root, worker) });

function settleIn(folder: string): void {
  mkdirSync(folder, { recursive: true });
  state.folder = folder;
  // tmpdir() reads TMPDIR on POSIX and TEMP or TMP on Windows.
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = folder;
}

/** A new folder beside the worker's, for the tests after a stray repository. The old one stays for the teardown. */
const moveOn = () => settleIn(mkdtempSync(join(root, `${worker}-`)));

// A repository in the worker's temp folder makes every temp folder after it look like a checkout, which fails
// unrelated tests that need a plain folder. Fail the test that made it, by name, and move the worker to a fresh folder,
// so no later test (of this file or a later one) sees it or is blamed for it. The run's teardown fails too and removes
// the run's folder with the stray. Nothing is deleted here: `tmpdir()` follows whatever a test set TMPDIR to.
// One left after the last test of a file (by an afterAll) has no test to blame: the next file moves on, and the
// teardown reports it.
if (existsSync(join(state.folder, ".git"))) moveOn();
else settleIn(state.folder);

afterEach(() => {
  const stray = join(state.folder, ".git");
  if (!existsSync(stray)) return;
  moveOn();
  expect.fail(`${expect.getState().currentTestName ?? "This test"} left a repository at ${stray}`);
});
