import { type History, takesOver } from "./judging.ts";
import { failedRuns, type Run, type State } from "./state.ts";

/**
 * What the Cortex image and its tests are made of: a change to one of these builds it again. A path ending in `/` is a
 * folder. The daily build catches what this list misses, and a new version of what the image is based on.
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
/** A commit that failed twice stays red: a third run of the same code would only hide that. */
const TRIES = 2;
/** The schedule asks four times an hour, as GitHub drops some: this long after a run ended, it may start another. */
const REST_MS = 40 * 60 * 1000;

/**
 * Whether all that a run lacked was a machine: GitHub ends a job as abandoned when it found none for it. That is red
 * like the rest, but says nothing about the commit, so it isn't one of its tries. A part of the tests that was
 * abandoned also left no result, which could have other causes, so that run does count.
 */
const lackedOnlyMachines = ({ failures }: Run) =>
  failures.length > 0 && failures.every((failure) => /^[\w-]+: abandoned$/.test(failure));

export interface PlanInput {
  commit: string;
  /** What started the run: the schedule is the only one that may leave a red commit alone. */
  event: string;
  state: State;
  /** Whether the commit has the full run's green status already. */
  green: boolean;
  now: Date;
  /** The files that changed since a commit, or null when that can't be told. */
  changedSince: (commit: string) => string[] | null;
  isBehind: History["isBehind"];
}

export interface Plan {
  run: boolean;
  why: string;
  image: boolean;
  mac: boolean;
}

export function planRun({ commit, event, state, green, now, changedSince, isBehind }: PlanInput): Plan {
  const nothing = { run: false, image: false, mac: false };
  const stale = (built: { at: string } | null) => !built || now.getTime() - Date.parse(built.at) >= DAY_MS;
  // Once a day the schedule goes over a green commit again: what the image and the Mac app stand on changes by itself,
  // and a release's run, which builds no Mac app, may have been the one that made it green.
  const due = event === "schedule" && (stale(state.image) || stale(state.mac));
  if (green && !due) return { ...nothing, why: "this commit passed the full run already" };
  // A run of a branch, or of an older commit for a release, says nothing about main, so main doesn't wait after it.
  const ofMain = (run: { commit: string }) =>
    takesOver(run.commit, state.green?.commit ?? null, { main: commit, isBehind });
  const last = state.runs.find(ofMain);
  if (event === "schedule" && last && now.getTime() - Date.parse(last.at) < REST_MS) {
    return { ...nothing, why: "the last full run of main ended less than 40 minutes ago" };
  }
  // A green run in between starts the count again, or the daily builds would stop for good.
  const failed = failedRuns(state, commit).filter((run) => !lackedOnlyMachines(run)).length;
  if (event === "schedule" && failed >= TRIES) {
    return { ...nothing, why: `this commit failed ${failed} full runs, and main hasn't moved since` };
  }
  const since = state.image && changedSince(state.image.commit);
  const isImageFile = (path: string) => IMAGE_FILES.some((f) => (f.endsWith("/") ? path.startsWith(f) : path === f));
  const image = stale(state.image) || !since || since.some(isImageFile);
  // A release builds the Mac app itself.
  const mac = event !== "release" && stale(state.mac);
  return { run: true, why: green ? "the daily builds are due" : "no green full run of this commit yet", image, mac };
}
