import { defineConfig } from "vitest/config";
import { recorded } from "./scripts/check/recording.ts";
import { testWorkers } from "./scripts/test-workers.ts";

/**
 * Every package's tests in one run, which is what `pnpm check` and CI use: one process and one pool of workers, each
 * package with its own config. `pnpm --filter <package> test <file>` still runs one package by itself.
 */
export default defineConfig({
  test: {
    ...testWorkers(),
    // As in apps/server/vitest.config.ts: a run has one setting for all its packages.
    silent: "passed-only",
    projects: ["packages/*", "apps/*", { test: recorded({ name: "scripts", include: ["scripts/**/*.test.ts"] }) }],
  },
});
