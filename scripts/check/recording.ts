import { fileURLToPath } from "node:url";

interface Setups {
  name?: string;
  include?: string[];
  setupFiles?: string | string[];
  globalSetup?: string | string[];
  [option: string]: unknown;
}

/**
 * A package's test config, with the recorder of the test map added while `RECORD_TESTS_TO` names a folder
 * (docs/features/checks.md). Every package's config goes through it, so that no package's tests are missing from the map.
 */
export function recorded<const T extends Setups>(test: T): T {
  if (!process.env.RECORD_TESTS_TO) return test;
  const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
  return {
    ...test,
    setupFiles: [...[test.setupFiles ?? []].flat(), path("record.ts")],
    globalSetup: [...[test.globalSetup ?? []].flat(), path("recordSetup.ts")],
    // A module from Vitest's cache on disk has no source map to turn its lines back with.
    fsModuleCache: false,
  };
}
