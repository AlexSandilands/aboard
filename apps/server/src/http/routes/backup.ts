import {
  BackupSource,
  CLOUD_BACKUPS_PATH,
  ConnectCloudBackupInput,
  DeployKeyInput,
  ImportTasksInput,
  RestoreBoardInput,
  RestoreTasksInput,
} from "@repo/contracts";
import type { Hono } from "hono";
import type { AppContext } from "../../app.ts";
import { actorOf, handle, parseBody, parseQuery } from "../respond.ts";

/**
 * Git backup status, the repo's machine folders, "Back up now", and restoring from the backup repo's commits (Settings →
 * Board → Data → Restore). Putting one task back from a backup file is the CLI's (restore-task), with the server stopped.
 */
export function registerBackupRoutes(app: Hono, { integrations }: AppContext): void {
  app.get(
    "/api/backup/status",
    handle((c) => c.json(integrations.backupStatus())),
  );
  app.get(
    "/api/backup/machines",
    handle(async (c) => c.json(await integrations.backupMachines())),
  );
  app.post(
    "/api/backup/run",
    handle(async (c) => c.json(await integrations.runBackup())),
  );
  app.get(
    "/api/backup/history",
    handle(async (c) => c.json(await integrations.backupHistory(c.req.query("machine") || undefined))),
  );
  app.get(
    "/api/backup/diff",
    handle(async (c) => c.json(await integrations.backupDiff(parseQuery(c, BackupSource)))),
  );
  app.post(
    "/api/backup/restore-tasks",
    handle(async (c) =>
      c.json(await integrations.restoreBackupTasks(await parseBody(c, RestoreTasksInput), actorOf(c))),
    ),
  );
  app.post(
    "/api/backup/restore-board",
    handle(async (c) => c.json(await integrations.restoreBackupBoard(await parseBody(c, RestoreBoardInput)))),
  );
  app.get(
    "/api/backup/machines/:name/tasks",
    handle(async (c) => c.json(await integrations.backupMachineTasks(c.req.param("name") ?? ""))),
  );
  app.post(
    "/api/backup/import-tasks",
    handle(async (c) => c.json(await integrations.importBackupTasks(await parseBody(c, ImportTasksInput), actorOf(c)))),
  );
  app.get(
    CLOUD_BACKUPS_PATH,
    handle((c) => c.json(integrations.cloudBackups())),
  );
  app.post(
    `${CLOUD_BACKUPS_PATH}/key`,
    handle(async (c) => c.json(integrations.backupDeployKey((await parseBody(c, DeployKeyInput)).repository))),
  );
  app.post(
    `${CLOUD_BACKUPS_PATH}/check`,
    handle(async (c) => c.json(await integrations.checkBackupDeployKey())),
  );
  app.post(
    `${CLOUD_BACKUPS_PATH}/connect`,
    handle(async (c) => {
      const { machineName } = await parseBody(c, ConnectCloudBackupInput);
      return c.json(await integrations.connectCloudBackup(machineName));
    }),
  );
  app.delete(
    CLOUD_BACKUPS_PATH,
    handle(async (c) => {
      await integrations.disconnectCloudBackup();
      return c.json({ ok: true });
    }),
  );
}
