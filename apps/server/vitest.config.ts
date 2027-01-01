import { defineConfig } from "vitest/config";
import { recorded } from "../../scripts/check/recording.ts";
import { testWorkers } from "../../scripts/test-workers.ts";

export default defineConfig({
  test: recorded({
    // noRealClis refuses the real gh, ssh, claude and codex: they reach GitHub and the developer's own logins.
    // Setup files run again for every test file, so afterFile's hooks are per file.
    // fastCommits turns off the per-commit fsync that a real board keeps.
    // tempRoot gives the run a temp folder of its own, with git kept from looking above it.
    globalSetup: ["src/test/tempRoot.ts"],
    setupFiles: [
      "src/test/inheritedEnv.ts",
      "src/test/noRealClis.ts",
      "src/test/afterFile.ts",
      "src/test/fastCommits.ts",
    ],
    // The files in a worker share one module graph rather than importing the server again for each, which is most
    // of a small file's time (and far more on Windows). A helper that keeps state between files has to reset it from
    // a setup file, as src/test/afterFile.ts does.
    isolate: false,
    // The default 5s is too tight for a test that opens a database and runs every migration when the machine is busy.
    // Tests that run real processes set their own limit (src/test/timeouts.ts).
    // The server logs as it works ([logins], [fleet], [sign-in]): thousands of lines a run. A failed test's log is
    // still printed, with it.
    silent: "passed-only",
    testTimeout: 15_000,
    hookTimeout: 30_000,
    ...testWorkers(),
  }),
});
