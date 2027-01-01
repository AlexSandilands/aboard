/** What the recorded functions can't say about a change. Each path here must exist: `pnpm check` fails on one that doesn't. */

/** A change here can change any test's result, so every test runs. A path ending in `/` is a folder. */
export const RUN_ALL = [
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "vitest.config.ts",
  "scripts/check.ts",
  "scripts/check/",
  "scripts/test-workers.ts",
  "packages/contracts/package.json",
];

/** A change here runs every test in those places. */
export const ALSO_RUN: { changed: string[]; tests: string[] }[] = [
  // How one app's tests are set up and started. What an app depends on is in the lockfile, above.
  ...["cli", "cortex", "desktop"].map((app) => ({
    changed: [`apps/${app}/package.json`, `apps/${app}/vitest.config.ts`],
    tests: [`apps/${app}/`],
  })),
  { changed: ["packages/contracts/vitest.config.ts"], tests: ["packages/contracts/"] },
  {
    changed: [
      "apps/server/package.json",
      "apps/server/vitest.config.ts",
      "apps/server/src/test/afterFile.ts",
      "apps/server/src/test/fastCommits.ts",
      "apps/server/src/test/inheritedEnv.ts",
      "apps/server/src/test/noRealClis.ts",
      "apps/server/src/test/tempRoot.ts",
    ],
    tests: ["apps/server/"],
  },
  {
    changed: [
      "apps/web/package.json",
      "apps/web/vite.config.ts",
      "apps/web/src/test/afterFile.ts",
      "apps/web/src/test/resetStores.ts",
    ],
    tests: ["apps/web/"],
  },
  // What a test starts as a process of its own, which the recorder doesn't see.
  { changed: ["scripts/full-run/"], tests: ["scripts/full-run/"] },
  { changed: ["apps/server/src/run.ts"], tests: ["apps/server/src/main.test.ts"] },
  { changed: ["apps/server/src/test/afterFile/"], tests: ["apps/server/src/test/afterFile.test.ts"] },
  // Every test that opens a database reads the migrations, so a change to them runs the tests that are about them.
  {
    changed: ["apps/server/src/db/migrations/"],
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
