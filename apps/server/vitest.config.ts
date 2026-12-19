import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";
import ShardSequencer from "./src/test/shardSequencer.ts";

// Windows starts processes slowly and the server suite starts many (git, shells), so with a worker per core the tests
// starve each other and time out. One core is left for those processes: on GitHub's 4-vCPU runner that is three
// workers, which finished the slowest shard sooner than two did.
const limitWorkers = process.platform === "win32";

export default defineConfig({
  test: {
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
    // CI's shards (--shard), split by how long each file takes rather than by count.
    sequence: { sequencer: ShardSequencer },
    // The default 5s is too tight for a test that opens a database and runs every migration when the machine is busy.
    // Tests that run real processes set their own limit (src/test/timeouts.ts).
    // The server logs as it works ([logins], [fleet], [sign-in]): thousands of lines a run. A failed test's log is
    // still printed, with it.
    silent: "passed-only",
    testTimeout: 15_000,
    hookTimeout: 30_000,
    ...(limitWorkers ? { maxWorkers: Math.max(1, availableParallelism() - 1) } : {}),
  },
});
