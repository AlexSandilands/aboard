import { BOARDS_PATH, CreateBoardInput, DeleteBoardInput, UpdateBoardInput, type BoardList } from "@repo/contracts";
import type { Context, Hono } from "hono";
import type { AppContext } from "../../app.ts";
import type { BoardScope } from "../../boards/types.ts";
import { AppError } from "../../errors.ts";
import { deviceOf } from "../caller.ts";
import { forbidden } from "../guard.ts";
import { ownerOnlyTo } from "../publicGuard.ts";
import { errorResponse, handle, idParam, noContent, parseBody } from "../respond.ts";

/** What an archived board still answers when something is changed: the server's own, which isn't the board's to refuse. */
const SERVERS_OWN = /^\/(?:api\/(?:boards|devices|session|runner|moves)|auth)(?:\/|$)/;

/** Keeps when a board was last used, and refuses changes to an archived one before a route starts on them. */
export function registerBoardRules(app: Hono, server: BoardScope): void {
  app.use("/api/*", async (c, next) => {
    const { method, path } = c.req;
    const reading = method === "GET" || method === "HEAD";
    if (SERVERS_OWN.test(path)) return next();
    if (!reading) {
      const refused = server.readOnly();
      if (refused) return errorResponse(c, new AppError("CONFLICT", refused));
    }
    if (!reading || path === "/api/board") server.used();
    return next();
  });
}

/**
 * The server's boards (docs/features/boards.md), the same at every board's address. Everybody who may use the server sees
 * them; only its owner changes them, so no agent's credential or tool does: on a cloud server the signed-in browser, on
 * a computer a page of this server, which a script on it can't pass for without meaning to.
 */
export function registerBoardRoutes(
  app: Hono,
  { config, server }: { config: AppContext["config"]; server: Pick<BoardScope, "boardId" | "boards"> },
): void {
  const { boards, boardId } = server;
  const cloud = config.role === "cortex";
  const manages = (c: Context): boolean =>
    cloud ? deviceOf(c)?.kind === "browser" : c.req.header("origin") !== undefined || fromPage(c);
  const cloudOwner = ownerOnlyTo("make, change and delete boards");

  app.use(`${BOARDS_PATH}/*`, async (c, next) => {
    if (c.req.method === "GET" || c.req.method === "HEAD") return next();
    if (cloud) return cloudOwner(c, next);
    // The guard has checked that it is this server's own. A browser sends it with every write; curl and an agent don't.
    if (c.req.header("origin") === undefined) {
      return forbidden(c, "Only the user makes, changes and deletes boards, in Settings under Boards");
    }
    return next();
  });
  app.get(
    BOARDS_PATH,
    handle((c) => c.json({ boards: boards.list(), current: boardId, canManage: manages(c) } satisfies BoardList)),
  );
  app.post(
    BOARDS_PATH,
    handle(async (c) => c.json(await boards.create(await parseBody(c, CreateBoardInput), boardId), 201)),
  );
  app.patch(
    `${BOARDS_PATH}/:id`,
    handle(async (c) => c.json(boards.update(idParam(c), await parseBody(c, UpdateBoardInput)))),
  );
  app.post(
    `${BOARDS_PATH}/:id/archive`,
    handle(async (c) => c.json(await boards.archive(idParam(c)))),
  );
  app.post(
    `${BOARDS_PATH}/:id/restore`,
    handle(async (c) => c.json(await boards.restore(idParam(c)))),
  );
  app.delete(
    `${BOARDS_PATH}/:id`,
    handle(async (c) => {
      await boards.delete(idParam(c), (await parseBody(c, DeleteBoardInput)).name);
      return noContent(c);
    }),
  );
}

/** Whether a page asked: a browser's read of its own server has no `Origin`, but says what it is for. */
const fromPage = (c: Context): boolean => c.req.header("sec-fetch-site") !== undefined;
