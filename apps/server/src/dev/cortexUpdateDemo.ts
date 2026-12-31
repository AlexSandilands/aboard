import {
  BRAND_REPOSITORY,
  brandEnv,
  type CortexRelease,
  type CortexRunBy,
  type CortexUpdate,
  type CortexUpdateOutcome,
  RELEASE_SETTLES_MS,
  releaseNotesUrl,
  runnerInstallCommand,
} from "@repo/contracts";
import { AppError } from "../errors.ts";
import { noRoomText } from "../updates/updater.ts";

// What the sandbox's Settings → Cortex shows of new versions (PUT /api/demo/cortex-update), since a build from source
// has none: an update on each kind of host, a pre-release, and one that is up to date.

const VERSION = "1.4.2";
const NEWER = "1.5.0";

export const DEMO_CORTEX_UPDATES = [
  "up-to-date",
  "too-new",
  "no-answer",
  "not-checked",
  "service",
  "service-updates-itself",
  "service-no-space",
  "service-downloading",
  "service-waiting",
  "service-restarting",
  "service-done",
  "service-failed",
  "service-came-back",
  "docker",
  "docker-no-volume",
  "docker-no-space",
  "docker-needs-image",
  "docker-downloading",
  "docker-waiting",
  "docker-restarting",
  "docker-done",
  "docker-failed",
  "docker-came-back",
  "railway",
  "railway-needs-image",
  "desktop",
  "other",
  "docker-prerelease",
  "docker-from-prerelease",
  "railway-prerelease",
] as const;
export type DemoCortexUpdate = (typeof DEMO_CORTEX_UPDATES)[number];

/** `refusal`: what pressing Update now is answered with. `noAnswer`: Check now gets none from GitHub. */
export type DemoUpdate = CortexUpdate & { refusal?: string; noAnswer?: boolean };

/** What the sandbox does for Check now, which asks nobody; null when GitHub is not to have answered. */
export function checkDemoUpdate(update: DemoUpdate, now: number): DemoUpdate | null {
  return update.noAnswer ? null : { ...update, checkedAt: new Date(now).toISOString() };
}

/** What the sandbox does for Update now, which has nothing to update: it waits, for ever, for two runs. */
export function startDemoUpdate(update: DemoUpdate, version: string): DemoUpdate {
  if (update.refusal) throw new AppError("CONFLICT", update.refusal);
  // One in the cloud has no computer: only what it does itself is waited for.
  const waitingFor = update.image
    ? ["#12 Dark mode for the settings page: Sail's merge-ready", "#31 Speed up search: Sail's merge-ready"]
    : ["#12 Dark mode for the settings page: Sail's Start planned tasks", "#31 Speed up search: a review"];
  return { ...update, outcome: null, progress: { state: "waiting", version, waitingFor } };
}

export function demoCortexUpdate(example: DemoCortexUpdate, now: number): DemoUpdate {
  const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  const release = (version: string): CortexRelease => ({
    version,
    prerelease: version.includes("-"),
    url: BRAND_REPOSITORY ? releaseNotesUrl(BRAND_REPOSITORY, version) : "https://example.com/releases",
    publishedAt: ago(50),
  });
  const hosted = (runBy: CortexRunBy) => runBy === "docker" || runBy === "railway";
  const on = (runBy: CortexRunBy, over: Partial<DemoUpdate> = {}): DemoUpdate => ({
    version: VERSION,
    runBy,
    image: hosted(runBy) ? { version: over.version ?? VERSION, volume: true } : null,
    checkedAt: ago(3),
    release: release(NEWER),
    upcoming: null,
    installCommand: null,
    updatesItself: hosted(runBy),
    progress: null,
    outcome: null,
    hostUrl: runBy === "railway" ? "https://railway.com/project/example/service/example" : null,
    ...over,
  });
  const command = runnerInstallCommand(NEWER, { env: { [brandEnv("CORTEX_BIND")]: "private" } });
  /** One that updates itself: the background service, or a Cortex in the cloud. */
  const itself = (runBy: "service" | "docker" | "railway", over: Partial<DemoUpdate> = {}) =>
    on(runBy, { installCommand: runBy === "service" ? command : null, updatesItself: true, ...over });
  const going = (runBy: "service" | "docker", state: "downloading" | "restarting") =>
    itself(runBy, { progress: { state, version: NEWER, waitingFor: [] } });
  const done = (runBy: "service" | "docker") =>
    itself(runBy, {
      version: NEWER,
      release: null,
      installCommand: null,
      // The update is on the volume: the image is still the one it was.
      ...(runBy === "docker" ? { image: { version: VERSION, volume: true } } : {}),
      outcome: { result: "done", from: VERSION, to: NEWER, at: ago(0.1), why: null, cameBack: false },
    });
  const failed = (runBy: "service" | "docker" | "railway", why: string, over: Partial<CortexUpdateOutcome> = {}) =>
    itself(runBy, {
      outcome: { result: "failed", from: VERSION, to: NEWER, at: ago(0.1), why, cameBack: false, ...over },
    });
  const noSpace = (folder: string) => noRoomText([{ folder, needed: 3.1 * 1024 ** 3, free: 1.2 * 1024 ** 3 }]);
  const BAD_DOWNLOAD = "The download doesn't match its checksum";
  const BAD_BOARD = 'the board "Work" doesn\'t open: no such column: tasks.due_at';
  const NEEDS_IMAGE = `Version ${NEWER} needs a new image: this one hasn't got all it uses`;
  switch (example) {
    case "up-to-date":
      return on("docker", { release: null });
    case "too-new":
      return on("docker", {
        release: null,
        upcoming: {
          ...release(NEWER),
          publishedAt: ago(0.5),
          installableAt: new Date(Date.parse(ago(0.5)) + RELEASE_SETTLES_MS).toISOString(),
        },
      });
    case "no-answer":
      return on("docker", { release: null, noAnswer: true });
    case "not-checked":
      return on("docker", { release: null, checkedAt: null });
    case "service":
      return on("service", { installCommand: command });
    case "service-updates-itself":
      return itself("service");
    case "service-no-space":
      return itself("service", { refusal: noSpace("/home/you") });
    case "docker-no-space":
      return itself("docker", { refusal: noSpace("/data/install") });
    case "service-downloading":
      return going("service", "downloading");
    case "docker-downloading":
      return going("docker", "downloading");
    case "service-waiting":
      return startDemoUpdate(itself("service"), NEWER);
    case "docker-waiting":
      return startDemoUpdate(itself("docker"), NEWER);
    case "service-restarting":
      return going("service", "restarting");
    case "docker-restarting":
      return going("docker", "restarting");
    case "service-done":
      return done("service");
    case "docker-done":
      return done("docker");
    case "service-failed":
      return failed("service", BAD_DOWNLOAD);
    case "docker-failed":
      return failed("docker", BAD_DOWNLOAD);
    case "service-came-back":
      return failed("service", BAD_BOARD, { cameBack: true });
    case "docker-came-back":
      return failed("docker", BAD_BOARD, { cameBack: true });
    case "docker-needs-image":
      return failed("docker", NEEDS_IMAGE, { needsImage: true });
    case "railway-needs-image":
      return failed("railway", NEEDS_IMAGE, { needsImage: true });
    case "docker-no-volume":
      return on("docker", { updatesItself: false, image: { version: VERSION, volume: false } });
    case "desktop":
      return on("desktop", { release: null, checkedAt: null });
    case "docker-prerelease":
      return on("docker", { version: "1.5.0-rc.1", release: release("1.5.0-rc.2") });
    case "docker-from-prerelease":
      return on("docker", { version: "1.5.0-rc.2" });
    case "railway-prerelease":
      return on("railway", { version: "1.5.0-rc.1", release: release("1.5.0-rc.2") });
    case "docker":
    case "railway":
    case "other":
      return on(example);
  }
}
