import { defineConfig } from "vitest/config";
import { recorded } from "../../scripts/check/recording.ts";
import { testWorkers } from "../../scripts/test-workers.ts";

export default defineConfig({ test: recorded(testWorkers()) });
