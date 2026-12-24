import {
  BOARD_FILES_PATH,
  BOARD_FILE_LEFT_OUT_HEADER,
  BringOldInput,
  DismissOldBoardsInput,
  MOVE_PART_BYTES,
  OLD_BOARDS_PATH,
  RemoveOldFolderInput,
  StartBoardUpload,
  type BoardFilesView,
  type Requester,
} from "@repo/contracts";
import { Readable } from "node:stream";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { AppError } from "../../errors.ts";
import type { BoardBringing } from "../../oldBoards/service.ts";
import { deviceOf } from "../caller.ts";
import { ownerOnlyTo } from "../publicGuard.ts";
import { errorResponse, handle, noContent, parseBody, parseQuery } from "../respond.ts";

// Cortex's routes for bringing boards in (docs/features/board-moves.md#migrating-into-cortex): the old board
// server's folder on its computer, and board files out and in. Only the owner at a browser uses them: a file holds every
// board's history, and bringing one in makes boards.

export function registerOldBoardRoutes(app: Hono, ctx: AppContext): void {
  const server = ctx.server;
  if (!server || ctx.config.role !== "cortex") return;
  const bringing = (): BoardBringing => {
    const it = server.bringing();
    if (!it) throw new AppError("NOT_FOUND", "This server doesn't bring boards in");
    return it;
  };
  const owner = ownerOnlyTo("bring boards in and export them");
  for (const path of [OLD_BOARDS_PATH, BOARD_FILES_PATH]) {
    app.use(path, owner);
    app.use(`${path}/*`, owner);
  }
  const by = (c: Context): Requester => {
    const device = deviceOf(c);
    return { kind: "owner", id: device?.id ?? null, name: device?.name ?? null };
  };

  app.get(
    OLD_BOARDS_PATH,
    handle(async (c) => c.json(await bringing().old())),
  );
  app.post(
    `${OLD_BOARDS_PATH}/bring`,
    handle(async (c) => {
      const { replaceStarter } = await parseBody(c, BringOldInput);
      return c.json(await bringing().bringOld(by(c), { replaceStarter }));
    }),
  );
  app.post(
    `${OLD_BOARDS_PATH}/remove`,
    handle(async (c) => {
      await bringing().removeOld(await parseBody(c, RemoveOldFolderInput));
      return noContent(c);
    }),
  );
  app.post(
    `${OLD_BOARDS_PATH}/dismiss`,
    handle(async (c) => {
      await bringing().dismissOld(await parseBody(c, DismissOldBoardsInput));
      return noContent(c);
    }),
  );

  app.get(
    `${BOARD_FILES_PATH}/export`,
    handle((c) => {
      const { board } = parseQuery(c, z.object({ board: z.string().max(100).optional() }));
      const file = bringing().export(board ?? null);
      return c.body(Readable.toWeb(file.stream) as ReadableStream, 200, {
        "content-type": "application/octet-stream",
        "content-length": String(file.bytes),
        "content-disposition": `attachment; filename="${file.fileName}"`,
        "cache-control": "no-store",
        ...(file.leftOut.length > 0
          ? { [BOARD_FILE_LEFT_OUT_HEADER]: encodeURIComponent(JSON.stringify(file.leftOut)) }
          : {}),
      });
    }),
  );
  app.get(
    BOARD_FILES_PATH,
    handle((c) => c.json({ sail: bringing().sail() } satisfies BoardFilesView)),
  );
  app.post(
    BOARD_FILES_PATH,
    handle(async (c) => c.json(bringing().startUpload(await parseBody(c, StartBoardUpload)), 201)),
  );
  app.put(
    `${BOARD_FILES_PATH}/:id/parts/:index`,
    bodyLimit({
      maxSize: MOVE_PART_BYTES + 1024,
      onError: (c) => errorResponse(c, new AppError("VALIDATION", "That part is too large")),
    }),
    handle(async (c) =>
      c.json(
        bringing().part(
          c.req.param("id") ?? "",
          Number(c.req.param("index")),
          new Uint8Array(await c.req.arrayBuffer()),
        ),
      ),
    ),
  );
  app.post(
    `${BOARD_FILES_PATH}/:id/import`,
    handle(async (c) => c.json(await bringing().importUpload(c.req.param("id") ?? "", by(c)))),
  );
}
