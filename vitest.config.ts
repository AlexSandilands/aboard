import { defineConfig } from "vitest/config";
import { testWorkers } from "./scripts/test-workers.ts";

// For the root's run of `scripts/`; each package has a config of its own.
export default defineConfig({ test: testWorkers() });
