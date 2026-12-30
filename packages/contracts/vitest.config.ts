import { defineConfig } from "vitest/config";
import { testWorkers } from "../../scripts/test-workers.ts";

export default defineConfig({
  test: {
    // Pure functions and schemas with no module state, so the files can share one module graph per worker
    // instead of re-importing zod and the contracts for each.
    isolate: false,
    ...testWorkers(),
  },
});
