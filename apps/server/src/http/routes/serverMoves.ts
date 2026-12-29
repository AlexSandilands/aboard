import {
  LOCAL_SERVER_MOVES_PATH,
  SERVER_MOVE_ALLOW_PATH,
  SERVER_MOVE_ALLOWED_PATH,
  SERVER_MOVE_BACK_PATH,
  SERVER_MOVE_HELLO_PATH,
  SERVER_MOVE_KEY_PATH,
  SERVER_MOVE_PART_BYTES,
  ServerMoveKeyExchange,
  SERVER_MOVES_PATH,
  SIGN_IN_PAGE_PATH,
  ServerMoveAllowRequest,
  ServerMoveBackRequest,
  ServerMoveConfirm,
  ServerMoveImages,
  ServerMoveManifest,
  ServerMoveSecrets,
  StartServerMoveInput,
  type Device,
  escapeHtml,
} from "@repo/contracts";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import type { BoardScope } from "../../boards/types.ts";
import type { ServerMoveRecord } from "../../db/repos/serverMoves.ts";
import { AppError } from "../../errors.ts";
import type { ServerMoves } from "../../serverMoves/index.ts";
import { moveOrigin } from "../../serverMoves/receiver.ts";
import { publicOrigin } from "../../signInConfig.ts";
import { readSessionCookie } from "../authCookies.ts";
import { clientAddressOf, deviceOf, fromPage, isLocalOwner } from "../caller.ts";
import { CANT_MANAGE } from "../managePaths.ts";
import { ownerOnlyTo } from "../publicGuard.ts";
import { errorResponse, handle, idParam, noContent, parseBody } from "../respond.ts";
import { page } from "../pages.ts";

// Moving the whole Cortex to another host (ADR 0043, docs/features/server-moves.md). Every Cortex has both sides: the
// owner's screen under /api/server-moves, where the old one drives the move, and the new one's question under
// /auth/server-move and its move API under /server-moves, which only the move's key opens.

const hidden = (fields: Record<string, string>) =>
  Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
    .join("");

const bearer = (c: Context): string | undefined => /^Bearer (.+)$/i.exec(c.req.header("authorization") ?? "")?.[1];

export function registerServerMoveRoutes(app: Hono, ctx: AppContext): void {
  const { server } = ctx;
  const { signIn, port } = ctx.config;
  if (!server || ctx.config.role !== "cortex" || !signIn) return;
  const moves = (): ServerMoves => {
    const found = server.serverMoves();
    if (!found) throw new AppError("NOT_FOUND", "This server doesn't move");
    return found;
  };
  const origin = () => publicOrigin(signIn, port);
  const { devices } = ctx.services;
  const browserOf = async (c: Context): Promise<Device | null> => {
    // The owner `local` sign-in let in from this computer has no cookie (ADR 0041): at a page, not an agent there.
    const owner = deviceOf(c);
    if (isLocalOwner(owner)) return fromPage(c) ? owner : null;
    const token = await readSessionCookie(c, signIn);
    const device = token ? devices.verify(token) : null;
    return device?.kind === "browser" ? device : null;
  };

  registerOwnersSide(app, server, moves, origin);
  registerNewSide(app, server, moves, origin, browserOf);
}

/** The old Cortex's side: the owner's move screen, for a page of this server. */
function registerOwnersSide(app: Hono, server: BoardScope, moves: () => ServerMoves, origin: () => string): void {
  const sender = () => moves().sender;
  const owner = ownerOnlyTo("move the server");
  app.use(`${LOCAL_SERVER_MOVES_PATH}/*`, async (c, next) => {
    // The browser comes back with the new Cortex's answer by a navigation: the state ties it to a move started here.
    if (c.req.path === SERVER_MOVE_ALLOWED_PATH) return next();
    return owner(c, next);
  });
  app.use(LOCAL_SERVER_MOVES_PATH, owner);
  app.get(
    `${LOCAL_SERVER_MOVES_PATH}/preview`,
    handle(async (c) => c.json(await sender().preview())),
  );
  app.get(
    `${LOCAL_SERVER_MOVES_PATH}/current`,
    handle((c) => c.json(sender().current())),
  );
  app.post(
    LOCAL_SERVER_MOVES_PATH,
    handle(async (c) => {
      const { target, replace } = await parseBody(c, StartServerMoveInput);
      return c.json(await sender().start(target, origin(), replace ?? null), 201);
    }),
  );
  app.get(SERVER_MOVE_ALLOWED_PATH, async (c) => {
    const back = `<a class="button primary" href="${escapeHtml(`${server.pagePath()}/settings/cortex#server.moves`)}">Back to Settings</a>`;
    try {
      const move = await sender().allowed(c.req.query());
      if (!move) return page(c, 400, "This move isn't waiting", "Start it again in Settings, under Move server.", back);
      if (move.stage === "cancelled") return page(c, 200, "The move was cancelled", "Nothing changed.", back);
      if (move.stage === "failed") return page(c, 200, "The move didn't start", move.error ?? "", back);
      return page(c, 200, "The server is moving", "Follow it in Settings, where each step shows.", back);
    } catch (error) {
      return page(c, 502, "The move didn't start", error instanceof Error ? error.message : String(error), back);
    }
  });
  app.post(
    `${LOCAL_SERVER_MOVES_PATH}/:id/retry`,
    handle((c) => c.json(sender().retry(idParam(c)))),
  );
  app.post(
    `${LOCAL_SERVER_MOVES_PATH}/:id/cancel`,
    handle(async (c) => c.json(await sender().cancel(idParam(c)))),
  );
  app.post(
    `${LOCAL_SERVER_MOVES_PATH}/:id/finish`,
    handle(async (c) => c.json(await sender().finish(idParam(c)))),
  );
  app.post(
    `${LOCAL_SERVER_MOVES_PATH}/:id/rollback`,
    handle(async (c) => c.json(await sender().rollback(idParam(c)))),
  );
  app.post(
    `${LOCAL_SERVER_MOVES_PATH}/:id/dismiss`,
    handle((c) => {
      sender().dismiss(idParam(c));
      return noContent(c);
    }),
  );
  // The new Cortex's: the copy the move left on the machine it came from, after its week.
  app.delete(
    `${LOCAL_SERVER_MOVES_PATH}/:id/old`,
    handle(async (c) => {
      await sender().deleteOld(idParam(c));
      return noContent(c);
    }),
  );
}

/** The new Cortex's side: the owner's question, the trade for a key, and the move API the key opens. */
function registerNewSide(
  app: Hono,
  server: BoardScope,
  moves: () => ServerMoves,
  origin: () => string,
  browserOf: (c: Context) => Promise<Device | null>,
): void {
  const receiver = () => moves().receiver;
  const notTheLink = (c: Context) =>
    page(c, 400, "This link isn't a server move's", "The Cortex that moves makes this link. Start again there.");
  const tooMany = (c: Context) => c.json({ error: "Too many tries. Wait a minute." }, 429);

  app.get(SERVER_MOVE_HELLO_PATH, (c) => c.json(receiver().hello()));

  app.get(SERVER_MOVE_ALLOW_PATH, async (c) => {
    const request = ServerMoveAllowRequest.safeParse(c.req.query());
    const from = request.success ? moveOrigin(request.data.from) : null;
    if (!request.success || !from) return notTheLink(c);
    // Signed in or not, the owner is asked: a browser that was signed in already says yes to nothing by itself.
    if (!(await browserOf(c))) {
      const returnTo = `${SERVER_MOVE_ALLOW_PATH}?${new URLSearchParams(c.req.query()).toString()}`;
      c.header("cache-control", "no-store");
      return c.redirect(`${origin()}${SIGN_IN_PAGE_PATH}?${new URLSearchParams({ returnTo }).toString()}`);
    }
    if (!(await browserOf(c))?.canManage) return page(c, 403, "This device can't manage Cortex", `${CANT_MANAGE}.`);
    const fields = hidden(request.data);
    const cancel =
      `<form method="post" action="${SERVER_MOVE_ALLOW_PATH}">${fields}` +
      `<button name="decision" value="cancel">Cancel</button></form>`;
    const why = receiver().notEmpty();
    if (why) {
      return page(
        c,
        400,
        "This Cortex isn't empty",
        `${why}, and a server move replaces all of it. Move the server to a Cortex you just installed.`,
        cancel,
        [from],
      );
    }
    return page(
      c,
      200,
      "Move a whole server here?",
      `Every board, device and machine of the Cortex at ${from} comes here, and this one takes its place. ` +
        "That one goes read-only, and you can move back to it within a week. Say yes only if you just asked for this there.",
      `<form method="post" action="${SERVER_MOVE_ALLOW_PATH}">${fields}` +
        `<button class="primary" name="decision" value="allow">Move the server here</button></form>${cancel}`,
      [from],
    );
  });

  app.post(SERVER_MOVE_ALLOW_PATH, async (c) => {
    const form = await c.req.parseBody();
    const request = ServerMoveAllowRequest.safeParse(form);
    const from = request.success ? moveOrigin(request.data.from) : null;
    if (!request.success || !from) return notTheLink(c);
    c.header("cache-control", "no-store");
    const answer = (query: Record<string, string>) =>
      c.redirect(`${from}${SERVER_MOVE_ALLOWED_PATH}?${new URLSearchParams(query).toString()}`, 303);
    const { state } = request.data;
    if (form.decision !== "allow") return answer({ state, error: "cancelled" });
    const device = await browserOf(c);
    if (!device) return page(c, 403, "Sign in first", "Only the owner's browser can allow a server move.");
    if (!device.canManage) return page(c, 403, "This device can't manage Cortex", `${CANT_MANAGE}.`);
    try {
      const code = receiver().allow(request.data, { kind: "owner", id: device.id, name: device.name });
      return answer({ state, code });
    } catch (error) {
      return page(c, 400, "The server can't move here", error instanceof Error ? error.message : String(error));
    }
  });

  app.post(SERVER_MOVE_KEY_PATH, async (c) => {
    c.header("cache-control", "no-store");
    const address = clientAddressOf(c);
    const failures = server.failedSignIns;
    if (failures.exceeded(address)) return tooMany(c);
    const input = ServerMoveKeyExchange.safeParse(await c.req.json().catch(() => null));
    const key = input.success ? receiver().trade(input.data.code, input.data.secret) : null;
    if (!key) {
      failures.failed(address);
      return c.json({ error: "That code is used, expired or not that Cortex's." }, 400);
    }
    return c.json(key);
  });

  app.post(
    SERVER_MOVE_BACK_PATH,
    handle(async (c) => {
      const address = clientAddressOf(c);
      if (server.failedSignIns.exceeded(address)) return tooMany(c);
      const key = bearer(c);
      const { from } = await parseBody(c, ServerMoveBackRequest);
      try {
        if (!key) throw new AppError("VALIDATION", "No return key");
        return c.json(receiver().back(key, from));
      } catch (error) {
        server.failedSignIns.failed(address);
        throw error;
      }
    }),
  );

  // The move API: each call with the key of the move it names.
  const opened = new WeakMap<Context, ServerMoveRecord>();
  const open = (c: Context): ServerMoveRecord | Response => {
    const address = clientAddressOf(c);
    const failures = server.failedSignIns;
    if (failures.exceeded(address)) return tooMany(c);
    const key = bearer(c);
    const move = key ? receiver().opened(idParam(c), key) : null;
    if (move) return move;
    failures.failed(address);
    return c.json({ error: { code: "VALIDATION", message: "This move's key isn't valid, or the move is over" } }, 401);
  };
  app.use(`${SERVER_MOVES_PATH}/:id/*`, async (c, next) => {
    const move = open(c);
    if (move instanceof Response) return move;
    opened.set(c, move);
    return next();
  });
  const moveOf = (c: Context): ServerMoveRecord => {
    const move = opened.get(c);
    if (!move) throw new AppError("NOT_FOUND", "No move");
    return move;
  };
  const limit = (maxSize: number) =>
    bodyLimit({ maxSize, onError: (c) => errorResponse(c, new AppError("VALIDATION", "That part is too large")) });

  // The key's guard above runs for `/server-moves/:id/*`; the status is at `/server-moves/:id` itself.
  app.get(
    `${SERVER_MOVES_PATH}/:id`,
    handle((c) => {
      const move = open(c);
      return move instanceof Response ? move : c.json(receiver().status(move));
    }),
  );
  app.post(
    `${SERVER_MOVES_PATH}/:id/files`,
    handle(async (c) => c.json(receiver().expect(moveOf(c), await parseBody(c, ServerMoveManifest)))),
  );
  app.put(
    `${SERVER_MOVES_PATH}/:id/files/:file/:part`,
    limit(SERVER_MOVE_PART_BYTES + 1024),
    handle(async (c) => {
      const file = Number(c.req.param("file"));
      const part = Number(c.req.param("part"));
      receiver().part(moveOf(c), file, part, new Uint8Array(await c.req.arrayBuffer()));
      return noContent(c);
    }),
  );
  // The images, while the old Cortex's boards still run.
  app.post(
    `${SERVER_MOVES_PATH}/:id/images`,
    handle(async (c) => c.json(receiver().images(moveOf(c), await parseBody(c, ServerMoveImages)))),
  );
  app.put(
    `${SERVER_MOVES_PATH}/:id/images/:file/:part`,
    limit(SERVER_MOVE_PART_BYTES + 1024),
    handle(async (c) => {
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      receiver().imagePart(moveOf(c), Number(c.req.param("file")), Number(c.req.param("part")), bytes);
      return noContent(c);
    }),
  );
  app.post(
    `${SERVER_MOVES_PATH}/:id/wait`,
    handle((c) => {
      receiver().wait(moveOf(c));
      return noContent(c);
    }),
  );
  app.put(
    `${SERVER_MOVES_PATH}/:id/secrets`,
    handle(async (c) => {
      receiver().secrets(moveOf(c), await parseBody(c, ServerMoveSecrets));
      return noContent(c);
    }),
  );
  app.post(
    `${SERVER_MOVES_PATH}/:id/build`,
    handle((c) => c.json(receiver().build(moveOf(c)))),
  );
  app.post(
    `${SERVER_MOVES_PATH}/:id/commit`,
    handle((c) => c.json(receiver().commit(moveOf(c)))),
  );
  app.post(
    `${SERVER_MOVES_PATH}/:id/confirm`,
    handle(async (c) => c.json(await receiver().confirm(moveOf(c), await parseBody(c, ServerMoveConfirm)))),
  );
  app.post(
    `${SERVER_MOVES_PATH}/:id/rollback`,
    handle(async (c) => c.json(await receiver().rollback(moveOf(c)))),
  );
  app.post(
    `${SERVER_MOVES_PATH}/:id/cancel`,
    handle(async (c) => {
      const { why } = await parseBody(c, z.object({ why: z.string().max(500).default("The old Cortex cancelled it") }));
      return c.json(receiver().cancel(moveOf(c), why));
    }),
  );
}
