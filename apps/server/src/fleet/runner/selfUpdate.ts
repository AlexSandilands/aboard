import { BRAND, compareReleaseVersions, type MachineUpdateState, type UpdateMachineRequest } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { logInfo, messageOf } from "../../integrations/util.ts";
import { releaseInstall, type ReleaseInstallDeps } from "../../releaseInstall.ts";

// A runner updating itself when its board asks (docs/features/fleet.md#updates). It never does so by
// itself. The new release is unpacked beside the running one, `current` is pointed at it, and the process exits so
// the service starts it; a failure at any point before that leaves the running version as it is.

/** How often a waiting update looks whether the runs have ended. */
const WAIT_POLL_MS = 15_000;
/** Long enough for the answer to the update request to leave before the process does. */
const RESTART_DELAY_MS = 500;

export interface SelfUpdateDeps extends ReleaseInstallDeps {
  /** Agent runs going on now. */
  runsInFlight(): number;
  /** Stops the server so the service starts the new release. */
  restart(): void;
  /**
   * Set for the runner in Cortex's process on this computer (localRunner.ts): it is part of that install, which updates
   * itself, so no board may move it to another version.
   */
  withApp?: boolean;
}

export interface SelfUpdater {
  /** Whether this runner can update itself: installed by the install script and run by its service. */
  available(): boolean;
  state(): MachineUpdateState;
  /**
   * Updates to `version`: at once when nothing runs or `now` is set, else when the runs have ended. Asking again
   * for the version already asked for changes nothing but `now`. Throws CONFLICT when the runner can't update itself.
   */
  request(input: UpdateMachineRequest): MachineUpdateState;
  /** Stops waiting. */
  stop(): void;
}

export function createSelfUpdater(deps: SelfUpdateDeps): SelfUpdater {
  const log = deps.log ?? console;
  const releases = deps.withApp ? null : releaseInstall(deps);

  let current: MachineUpdateState = { state: "idle", targetVersion: null, error: null };
  let waiting: NodeJS.Timeout | null = null;

  const stopWaiting = () => {
    if (waiting) clearInterval(waiting);
    waiting = null;
  };

  async function install(version: string): Promise<void> {
    if (!releases) throw new Error("This runner can't update itself");
    await releases.fetch(version);
    releases.pointAt(releases.nameOf(version));
    // The release left behind (the one running now) stays, to go back to by hand; older ones go.
    releases.keepOnly([releases.nameOf(version), releases.nameOf(BRAND.version)]);
  }

  async function run(version: string): Promise<void> {
    try {
      await install(version);
    } catch (error) {
      log.warn(`[update] ${BRAND.version} → ${version} failed: ${messageOf(error)}`);
      current = { state: "failed", targetVersion: version, error: messageOf(error) };
      return;
    }
    current = { state: "restarting", targetVersion: version, error: null };
    log.warn(`[update] ${BRAND.version} → ${version}: restarting`);
    setTimeout(() => deps.restart(), RESTART_DELAY_MS);
  }

  function start(version: string): void {
    stopWaiting();
    logInfo(log, "update", `${BRAND.version} → ${version}: starting`);
    current = { state: "downloading", targetVersion: version, error: null };
    void run(version);
  }

  return {
    available: () => releases !== null,
    state: () => current,
    request({ version, now }) {
      if (version === BRAND.version) {
        stopWaiting();
        current = { state: "idle", targetVersion: null, error: null };
        return current;
      }
      if (deps.withApp) {
        throw new AppError(
          "CONFLICT",
          `This runner is part of ${BRAND.name} on this machine and updates with it, never at a board's request. ` +
            `Update ${BRAND.name} here.`,
        );
      }
      if (!releases) {
        throw new AppError(
          "CONFLICT",
          "This runner wasn't installed by the install script, or isn't running as its service, so it can't update " +
            "itself. Run the install script on the machine again.",
        );
      }
      // Migrations only go forward, so neither does a runner, whoever asks.
      if (compareReleaseVersions(version, BRAND.version) < 0) {
        throw new AppError("CONFLICT", `This runner is on ${BRAND.version} and is never moved back to ${version}.`);
      }
      const same = current.targetVersion === version;
      if (same && (current.state === "downloading" || current.state === "restarting")) return current;
      if (now || deps.runsInFlight() === 0) {
        start(version);
        return current;
      }
      if (same && current.state === "waiting") return current;
      stopWaiting();
      logInfo(log, "update", `${BRAND.version} → ${version}: waiting for ${deps.runsInFlight()} run(s) to end`);
      current = { state: "waiting", targetVersion: version, error: null };
      waiting = setInterval(() => {
        if (deps.runsInFlight() === 0) start(version);
      }, WAIT_POLL_MS);
      waiting.unref();
      return current;
    },
    stop: stopWaiting,
  };
}
