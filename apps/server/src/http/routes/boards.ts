import { BOARDS_PATH, CreateBoardInput, DeleteBoardInput, UpdateBoardInput, type BoardList } from "@repo/contracts";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { AppContext } from "../../app.ts";
import type { BoardScope } from "../../boards/types.ts";
import { AppError } from "../../errors.ts";
import { canManage, fromPage } from "../caller.ts";
import { forbidden } from "../guard.ts";
import { ownerOnlyTo } from "../publicGuard.ts";
import { errorResponse, handle, idParam, noContent, parseBody, timedJson } from "../respond.ts";

/** What an archived board still answers when something is changed: the server's own, which isn't the board's to refuse. */
const SERVERS_OWN =
  /^\/(?:api\/(?:boards|commands|cli-key|devices|session|runner|moves|migration|server-moves|old-boards|board-files|backup)|auth)(?:\/|$)/;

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
 * Lets only the owner change boards, this server's or those on a machine's computer (ADR 0038): on a cloud server the
 * signed-in browser, on a computer a page of this server. The guard has checked that an `Origin` is this server's own;
 * a browser sends one with every write, and curl and an agent don't.
 */
export function boardsOwnerOnly(config: AppContext["config"]): MiddlewareHandler {
  const cloudOwner = ownerOnlyTo("make, change and delete boards");
  return async (c, next) => {
    if (config.role === "cortex") return cloudOwner(c, next);
    if (c.req.header("origin") === undefined) {
      return forbidden(c, "Only the user makes, changes and deletes boards, in Settings under Boards");
    }
    return next();
  };
}

/**
 * The server's boards (docs/features/boards.md), the same at every board's address. Everybody who may use the server sees
 * them; only its owner changes them, so no agent's credential or tool does: on a cloud server a signed-in browser that can
 * manage Cortex (the guard's, ADR 0051), on a computer a page of this server, which a script on it can't pass for without
 * meaning to.
 */
export function registerBoardRoutes(
  app: Hono,
  { config, server }: { config: AppContext["config"]; server: Pick<BoardScope, "boardId" | "boards"> },
): void {
  const { boards, boardId } = server;
  const cloud = config.role === "cortex";
  const manages = (c: Context): boolean => (cloud ? canManage(c) : fromPage(c));
  const owners = boardsOwnerOnly(config);
  app.use(`${BOARDS_PATH}/*`, async (c, next) =>
    c.req.method === "GET" || c.req.method === "HEAD" ? next() : owners(c, next),
  );
  app.get(
    BOARDS_PATH,
    handle((c) =>
      timedJson(
        c,
        () =>
          ({
            boards: boards.list(),
            current: boardId,
            canManage: manages(c),
            serverMovedTo: boards.serverMovedTo(),
          }) satisfies BoardList,
      ),
    ),
  );
  app.post(
    BOARDS_PATH,
    handle(async (c) => c.json(await boards.create(await parseBody(c, CreateBoardInput)), 201)),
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
