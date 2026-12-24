import {
  BACKUPS_PATH,
  BackupSource,
  BringBackInput,
  ConnectBackupInput,
  DeployKeyInput,
  RestoreBoardInput,
  RestoreTasksInput,
  RunBackupInput,
} from "@repo/contracts";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import type { CortexBackup } from "../../cortexBackup/index.ts";
import { AppError } from "../../errors.ts";
import { ownerAsking } from "../caller.ts";
import { ownerOnlyTo } from "../publicGuard.ts";
import { actorOf, handle, noContent, parseBody, parseQuery } from "../respond.ts";

/**
 * The backup of every board (docs/features/backup.md): how it is doing, "Back up now", the GitHub repository it goes to,
 * and what it can bring back. The same at every board's address, and only for the owner at a device that can manage Cortex
 * (managePaths.ts), reading included: it holds every task of every board. Putting one task back from a backup file is the CLI's (restore-task), with the server stopped.
 */
export function registerBackupRoutes(app: Hono, ctx: AppContext): void {
  const server = ctx.server;
  if (!server || ctx.config.role !== "cortex") return;
  const backup = (): CortexBackup => {
    const it = server.backup();
    if (!it) throw new AppError("NOT_FOUND", "This server keeps no backup");
    return it;
  };
  const owner = ownerOnlyTo("back up and restore boards");
  app.use(BACKUPS_PATH, owner);
  app.use(`${BACKUPS_PATH}/*`, owner);

  app.get(
    BACKUPS_PATH,
    handle((c) => c.json(backup().view())),
  );
  app.post(
    `${BACKUPS_PATH}/run`,
    handle(async (c) => c.json(await backup().run((await parseBody(c, RunBackupInput)).evenIf))),
  );

  app.post(
    `${BACKUPS_PATH}/key`,
    handle(async (c) => c.json(backup().deployKey((await parseBody(c, DeployKeyInput)).repository))),
  );
  app.post(
    `${BACKUPS_PATH}/check`,
    handle(async (c) => c.json(await backup().check())),
  );
  app.post(
    `${BACKUPS_PATH}/connect`,
    handle(async (c) => c.json(await backup().connect(await parseBody(c, ConnectBackupInput)))),
  );
  app.delete(
    `${BACKUPS_PATH}/repository`,
    handle(async (c) => {
      await backup().disconnect();
      return noContent(c);
    }),
  );

  app.get(
    `${BACKUPS_PATH}/boards`,
    handle(async (c) => c.json(await backup().boards())),
  );
  app.get(
    `${BACKUPS_PATH}/history`,
    handle(async (c) => {
      const { folder, before } = parseQuery(c, z.object({ folder: z.string(), before: z.string().optional() }));
      return c.json(await backup().history(folder, before));
    }),
  );
  app.get(
    `${BACKUPS_PATH}/diff`,
    handle(async (c) => c.json(await backup().diff(parseQuery(c, BackupSource)))),
  );
  app.post(
    `${BACKUPS_PATH}/restore-tasks`,
    handle(async (c) => c.json(await backup().restoreTasks(await parseBody(c, RestoreTasksInput), actorOf(c)))),
  );
  app.post(
    `${BACKUPS_PATH}/restore-board`,
    handle(async (c) => c.json(await backup().restoreBoard(await parseBody(c, RestoreBoardInput), ownerAsking(c)))),
  );
  app.post(
    `${BACKUPS_PATH}/bring-back`,
    handle(async (c) => c.json(await backup().bringBack(await parseBody(c, BringBackInput), ownerAsking(c)))),
  );
}
