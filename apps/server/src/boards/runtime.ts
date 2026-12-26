import type { AppContext } from "../app.ts";
import type { Db } from "../db/database.ts";
import { catchUpWithZone } from "./zone.ts";
import { track } from "../integrations/loopMonitor.ts";

const TRASH_PURGE_INTERVAL_MS = 60 * 60 * 1000;

/** Starts what a board or a runner does by itself, once its server listens. Returns what stops it. */
export function startWork(ctx: AppContext & { db: Db }, { pollers }: { pollers: boolean }): () => void {
  const { services, integrations, config } = ctx;
  // Runs a previous process left going can't be finished; flag them whether or not Sail runs now. Those going on
  // a machine are read again there instead (fleet.md#after-a-restart).
  const recovered = services.sail.recover();
  // A hand-over to a picked machine the restart cut short leaves no hold: that task is picked again (ADR 0039).
  if (config.role !== "runner") services.machinePicks.recover();
  // The trash keeps deleted tasks for the retention setting; past it they go for good, checked now and hourly. The
  // images' sweep goes with it: a runner that takes no uploads still drops what it kept of tasks it gave back.
  const emptyTrash = () => {
    try {
      services.tasks.purgeExpired();
    } catch (error) {
      console.error("Emptying the trash failed:", error);
    }
    try {
      services.attachments.sweep();
    } catch (error) {
      console.error("Cleaning up images failed:", error);
    }
  };
  const purgeTrash = () => track("emptying the trash", emptyTrash);
  purgeTrash();
  const trashTimer = setInterval(purgeTrash, TRASH_PURGE_INTERVAL_MS).unref();
  services.projects.ensureGeneral();
  if (config.role === "cortex") {
    catchUpWithZone(ctx);
    services.shared.catchUp();
  }
  if (pollers) integrations.start();
  integrations.resumeImports();
  // Not a poller: it is how a task a machine holds stays the board's, so it runs whether or not the pollers do.
  if (config.role !== "runner") integrations.fleetSync.start();
  void integrations.reattach(recovered.reattach);
  return () => {
    integrations.stop();
    clearInterval(trashTimer);
  };
}

/** What is left of that for an archived board: its images still go to the bucket, or come back from it. */
export function startArchived({ integrations }: AppContext, { pollers }: { pollers: boolean }): () => void {
  if (pollers) integrations.start();
  return () => integrations.stop();
}
