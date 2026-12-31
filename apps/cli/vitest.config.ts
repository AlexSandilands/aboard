import { defineConfig } from "vitest/config";
import { testWorkers } from "../../scripts/test-workers.ts";

// The hook that stops a test's server has the server's own limit; those tests set theirs.
export default defineConfig({ test: { hookTimeout: 30_000, ...testWorkers() } });
