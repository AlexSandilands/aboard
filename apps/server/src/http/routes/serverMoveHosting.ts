import {
  FLEET_JOIN_SERVER_PATH,
  FLEET_SERVER_MOVE_PATH,
  FLEET_SERVER_MOVE_RELAY_PATH,
  FLEET_SERVER_MOVED_PATH,
  ServerMoveHostRequest,
  ServerMovedNotice,
  JoinServerNotice,
} from "@repo/contracts";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { AppError } from "../../errors.ts";
import { joinServer } from "../../serverMoves/joinServer.ts";
import { handle, noContent, parseBody } from "../respond.ts";

// A runner's side of a server move (ADR 0043), which only the server it is connected to calls, over that connection:
// whether it can host the server, starting the Cortex that takes it, passing the move's calls to it, and following the
// server to its new address.

export function registerServerMoveHostingRoutes(app: Hono, ctx: AppContext): void {
  const { config } = ctx;
  if (config.role !== "runner") return;
  const hosting = () => {
    if (!ctx.serverMoveHosting) throw new AppError("NOT_FOUND", "This runner can't host a server");
    return ctx.serverMoveHosting;
  };

  app.get(
    FLEET_SERVER_MOVE_PATH,
    handle(async (c) => c.json(await hosting().info())),
  );
  app.post(
    FLEET_SERVER_MOVE_PATH,
    handle(async (c) => {
      await hosting().start(await parseBody(c, ServerMoveHostRequest));
      return noContent(c);
    }),
  );
  app.delete(
    FLEET_SERVER_MOVE_PATH,
    handle(async (c) => {
      await hosting().stop();
      return noContent(c);
    }),
  );
  app.delete(
    `${FLEET_SERVER_MOVE_PATH}/old`,
    handle(async (c) => {
      const { moveId } = await parseBody(c, z.object({ moveId: z.string().min(1).max(64) }));
      await hosting().deleteOld(moveId);
      return noContent(c);
    }),
  );
  app.all(`${FLEET_SERVER_MOVE_RELAY_PATH}/*`, async (c) =>
    hosting().relay(c.req.raw, c.req.path.slice(FLEET_SERVER_MOVE_RELAY_PATH.length)),
  );

  // The server this runner works for moved: it connects to the new address, once that answers as the same server to its
  // credential. Nothing changes when it doesn't.
  app.post(
    FLEET_SERVER_MOVED_PATH,
    handle(async (c) => {
      const { url } = await parseBody(c, ServerMovedNotice);
      return c.json(await hosting().followServer(url));
    }),
  );

  // The old local board this runner worked for migrated into a Cortex (#399): it joins that Cortex with the code it was
  // given, as `connect` would, and works for it from then on.
  app.post(
    FLEET_JOIN_SERVER_PATH,
    handle(async (c) => {
      const { url, code } = await parseBody(c, JoinServerNotice);
      return c.json(await joinServer(ctx, hosting().runnerHome, url, code));
    }),
  );
}
