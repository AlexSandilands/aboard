import { defineConfig } from "vitest/config";
import { recorded } from "../../scripts/check/recording.ts";
import { testWorkers } from "../../scripts/test-workers.ts";

// As the server's: the default 5s is too tight for a test's first connection or file on a busy Windows runner.
export default defineConfig({ test: recorded({ testTimeout: 15_000, ...testWorkers() }) });
