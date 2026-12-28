import {
  BRAND_REPOSITORY,
  brandEnv,
  type CortexRelease,
  type CortexRunBy,
  type CortexUpdate,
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
  "railway",
  "desktop",
  "other",
  "docker-prerelease",
  "docker-from-prerelease",
  "railway-prerelease",
] as const;
export type DemoCortexUpdate = (typeof DEMO_CORTEX_UPDATES)[number];

/** `refusal`: what pressing Update now is answered with. */
export type DemoUpdate = CortexUpdate & { refusal?: string };

/** What the sandbox does for Update now, which has nothing to update: it waits, for ever, for two runs. */
export function startDemoUpdate(update: DemoUpdate, version: string): DemoUpdate {
  if (update.refusal) throw new AppError("CONFLICT", update.refusal);
  const waitingFor = [
    "#12 Dark mode for the settings page: Sail's Start planned tasks",
    "#31 Speed up search: a review",
  ];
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
  const on = (runBy: CortexRunBy, over: Partial<DemoUpdate> = {}): DemoUpdate => ({
    version: VERSION,
    runBy,
    checkedAt: ago(3),
    release: release(NEWER),
    installCommand: null,
    updatesItself: false,
    progress: null,
    outcome: null,
    hostUrl: runBy === "railway" ? "https://railway.com/project/example/service/example" : null,
    ...over,
  });
  const command = runnerInstallCommand(NEWER, { env: { [brandEnv("CORTEX_BIND")]: "private" } });
  const itself = (over: Partial<DemoUpdate> = {}) =>
    on("service", { installCommand: command, updatesItself: true, ...over });
  const failed = (why: string, cameBack: boolean) =>
    itself({ outcome: { result: "failed", from: VERSION, to: NEWER, at: ago(0.1), why, cameBack } });
  switch (example) {
    case "up-to-date":
      return on("docker", { release: null });
    case "not-checked":
      return on("docker", { release: null, checkedAt: null });
    case "service":
      return on("service", { installCommand: command });
    case "service-updates-itself":
      return itself();
    case "service-no-space":
      return itself({ refusal: noRoomText([{ folder: "/home/you", needed: 3.1 * 1024 ** 3, free: 1.2 * 1024 ** 3 }]) });
    case "service-downloading":
      return itself({ progress: { state: "downloading", version: NEWER, waitingFor: [] } });
    case "service-waiting":
      return startDemoUpdate(itself(), NEWER);
    case "service-restarting":
      return itself({ progress: { state: "restarting", version: NEWER, waitingFor: [] } });
    case "service-done":
      return itself({
        version: NEWER,
        release: null,
        installCommand: null,
        outcome: { result: "done", from: VERSION, to: NEWER, at: ago(0.1), why: null, cameBack: false },
      });
    case "service-failed":
      return failed("The download doesn't match its checksum", false);
    case "service-came-back":
      return failed('the board "Work" doesn\'t open: no such column: tasks.due_at', true);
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
