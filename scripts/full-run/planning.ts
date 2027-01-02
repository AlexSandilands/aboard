import { retriesRun } from "./judging.ts";
import type { State } from "./state.ts";

/**
 * What the Cortex image and its tests are made of: a change to one of these builds it again. A path ending in `/` is a
 * folder. The next run after a day builds it anyway, which catches what this list misses, and a new version of
 * what the image is based on.
 */
export const IMAGE_FILES = [
  "apps/cli/",
  "apps/cortex/",
  "apps/server/package.json",
  "apps/server/scripts/bundle.ts",
  "apps/server/scripts/bundleServer.ts",
  "apps/server/scripts/tarball.ts",
  "apps/server/src/boards/",
  "apps/server/src/bucketConfig.ts",
  "apps/server/src/config.ts",
  "apps/server/src/dataFolder.ts",
  "apps/server/src/db/",
  "apps/server/src/durableFile.ts",
  "apps/server/src/integrations/backup/",
  "apps/server/src/integrations/bucket/",
  "apps/server/src/integrations/updateCheck.ts",
  "apps/server/src/cortexBackup/",
  "apps/server/src/releaseInstall.ts",
  "apps/server/src/run.ts",
  "apps/server/src/services/attachments.ts",
  "apps/server/src/services/imageCopies.ts",
  "apps/server/src/signInConfig.ts",
  "apps/server/src/updates/",
  "apps/web/index.html",
  "apps/web/package.json",
  "apps/web/vite.config.ts",
  "scripts/test-workers.ts",
  "packages/contracts/package.json",
  "packages/contracts/src/brand.ts",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".github/scripts/cortex-image-lib.sh",
  ".github/scripts/cortex-image-test.sh",
  ".github/scripts/cortex-image-update-test.sh",
  ".github/workflows/full-run.yml",
  "scripts/check/recording.ts",
];

const DAY_MS = 24 * 60 * 60 * 1000;

export interface PlanInput {
  commit: string;
  /**
   * What started the run: `push`, `workflow_dispatch` for a person, `retry` for a run that lacked a machine, or
   * `release` for a commit that was asked for.
   */
  event: string;
  /** The commit a `retry` is for. */
  retryOf?: string;
  state: State;
  /** Whether the commit has the full run's green status already. */
  green: boolean;
  /** The commit main is at now, or null when that can't be told. */
  main: string | null;
  now: Date;
  /** The files that changed since a commit, or null when that can't be told. */
  changedSince: (commit: string) => string[] | null;
}

export interface Plan {
  run: boolean;
  why: string;
  image: boolean;
  mac: boolean;
}

export function planRun({ commit, event, retryOf, state, green, main, now, changedSince }: PlanInput): Plan {
  const nothing = { run: false, image: false, mac: false };
  if (green) return { ...nothing, why: "this commit passed the full run already" };
  // It waited while main moved on. The merge that moved it started a run too, which waits behind this one and answers
  // for both. Only a merge marked to skip CI starts none, and then the alarm tells.
  if (event === "push" && main && main !== commit) {
    return { ...nothing, why: `main has moved on to ${main.slice(0, 9)}, whose run answers for this commit too` };
  }
  // Main can move before the retry is started, or while it waits: then a merge's own run is the one that counts.
  if (event === "retry" && (retryOf !== commit || !retriesRun(state, { commit, event, main }))) {
    return { ...nothing, why: "the commit to try again isn't main's newest any more, or has had its answer" };
  }
  const stale = (built: { at: string } | null) => !built || now.getTime() - Date.parse(built.at) >= DAY_MS;
  const since = state.image && changedSince(state.image.commit);
  const isImageFile = (path: string) => IMAGE_FILES.some((f) => (f.endsWith("/") ? path.startsWith(f) : path === f));
  const image = stale(state.image) || !since || since.some(isImageFile);
  // A release builds the Mac app itself.
  const mac = event !== "release" && stale(state.mac);
  return { run: true, why: "no green full run of this commit yet", image, mac };
}
