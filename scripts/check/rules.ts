/** What the recorded functions can't say about a change. Each path here must exist: `pnpm check` fails on one that doesn't. */

/** A change here can change any test's result, so every test runs. A path ending in `/` is a folder. */
export const RUN_ALL = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "vitest.config.ts",
  "scripts/check.ts",
  "scripts/check/",
  "scripts/test-workers.ts",
  "apps/cli/package.json",
  "apps/cli/vitest.config.ts",
  "apps/cortex/package.json",
  "apps/cortex/vitest.config.ts",
  "apps/desktop/package.json",
  "apps/desktop/vitest.config.ts",
  "apps/server/package.json",
  "apps/server/vitest.config.ts",
  "apps/server/src/test/afterFile.ts",
  "apps/server/src/test/fastCommits.ts",
  "apps/server/src/test/inheritedEnv.ts",
  "apps/server/src/test/noRealClis.ts",
  "apps/server/src/test/tempRoot.ts",
  "apps/web/package.json",
  "apps/web/src/test/afterFile.ts",
  "apps/web/src/test/resetStores.ts",
  "apps/web/vite.config.ts",
  "packages/contracts/package.json",
  "packages/contracts/vitest.config.ts",
];

/** Every test that opens a database reads the migrations, so a change to them runs the tests that are about them. */
export const ALSO_RUN: { changed: string; tests: string[] }[] = [
  {
    changed: "apps/server/src/db/migrations/",
    tests: [
      "apps/server/src/db/",
      "apps/server/src/services/backup/",
      "apps/server/src/cortexBackup/restore.test.ts",
      "apps/server/src/oldBoards/",
    ],
  },
];

/** Code whose change also runs the key tests: the few that run the most of the server between them. */
export const KEY_TESTS_FOR = ["apps/server/", "packages/contracts/", "skills/"];

export const under = (path: string, place: string): boolean =>
  place.endsWith("/") ? path.startsWith(place) : path === place;
