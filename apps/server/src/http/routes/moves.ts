import {
  BRAND,
  LOCAL_MIGRATION_PATH,
  LOCAL_MOVES_PATH,
  MAX_ATTACHMENT_BYTES,
  MOVE_ALLOW_PATH,
  MOVE_ALLOWED_PATH,
  MOVE_HELLO_PATH,
  MOVE_JOIN_CODE_PATH,
  MOVE_CHECKOUTS_PATH,
  MOVE_KEY_PATH,
  MOVE_PART_BYTES,
  MOVE_PROTOCOL,
  MOVES_PATH,
  MoveAllowRequest,
  MoveDirection,
  MoveKeyExchange,
  MoveManifest,
  SIGN_IN_PAGE_PATH,
  StartMigrationInput,
  StartMoveInput,
  type Device,
  type MigrationView,
  type MoveHello,
  type MoveView,
} from "@repo/contracts";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import type { BoardScope } from "../../boards/types.ts";
import { migrationNames } from "../../db/database.ts";
import type { MoveRecord } from "../../db/repos/moves.ts";
import { AppError } from "../../errors.ts";
import type { CortexMoves } from "../../moves/cortexSide.ts";
import type { Migration } from "../../moves/migration.ts";
import { publicOrigin } from "../../signInConfig.ts";
import { readSessionCookie } from "../authCookies.ts";
import { clientAddressOf, deviceOf, fromPage, isLocalOwner } from "../caller.ts";
import { forbidden } from "../guard.ts";
import { errorResponse, handle, idParam, noContent, parseBody, parseQuery } from "../respond.ts";
import { escapeHtml, page } from "./auth.ts";

// Moving a board between a computer and Cortex (ADR 0037, docs/features/board-moves.md). A computer serves its move
// screen's routes under /api/moves; a cloud server serves the owner's question under /auth/move and the move API under
// /moves, which only a move key opens.

/** Where the computer's server listens: the one address the owner's browser is ever sent on to. */
const answerUrl = (port: number, query: Record<string, string>): string =>
  `http://127.0.0.1:${port}${MOVE_ALLOWED_PATH}?${new URLSearchParams(query).toString()}`;

const hidden = (fields: Record<string, string | number>) =>
  Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(String(value))}">`)
    .join("");

export function registerMoveRoutes(app: Hono, ctx: AppContext): void {
  const { server } = ctx;
  if (!server) return;
  if (ctx.config.role === "cortex") registerCortexRoutes(app, ctx, server);
  else if (ctx.config.role !== "runner") registerComputerRoutes(app, server);
}

/** The computer's move screen, for a page of this server. */
function registerComputerRoutes(app: Hono, server: BoardScope): void {
  const moves = () => {
    const computer = server.moves().computer;
    if (!computer) throw new AppError("NOT_FOUND", "This server doesn't move boards");
    return computer;
  };
  const migration = (): Migration => {
    const it = server.moves().migration;
    if (!it) throw new AppError("NOT_FOUND", "This server doesn't migrate boards");
    return it;
  };
  // Only the owner moves a board: a page of this server, which sends Origin with every write; curl and agents don't.
  for (const path of [LOCAL_MOVES_PATH, LOCAL_MIGRATION_PATH]) {
    app.use(`${path}/*`, async (c, next) => {
      if (c.req.method === "GET" || c.req.method === "HEAD") return next();
      if (c.req.header("origin") === undefined) {
        return forbidden(c, "Only the user moves a board, in Settings under Integrations, Boards");
      }
      return next();
    });
  }
  app.use(LOCAL_MIGRATION_PATH, async (c, next) =>
    c.req.method !== "GET" && c.req.header("origin") === undefined
      ? forbidden(c, "Only the user migrates the boards, in Settings under Integrations, Boards")
      : next(),
  );
  app.get(
    `${LOCAL_MIGRATION_PATH}/preview`,
    handle(async (c) => c.json(await migration().preview())),
  );
  app.post(
    LOCAL_MIGRATION_PATH,
    handle(async (c) => c.json(await migration().start(await parseBody(c, StartMigrationInput)), 201)),
  );
  app.get(
    `${LOCAL_MIGRATION_PATH}/current`,
    handle((c) => c.json({ migration: migration().current() } satisfies { migration: MigrationView | null })),
  );
  app.post(
    `${LOCAL_MIGRATION_PATH}/retry`,
    handle((c) => c.json(migration().retry())),
  );
  app.post(
    `${LOCAL_MIGRATION_PATH}/cancel`,
    handle(async (c) => c.json(await migration().cancel())),
  );
  app.post(
    `${LOCAL_MIGRATION_PATH}/machines`,
    handle(async (c) => c.json(await migration().machinesAgain())),
  );
  app.post(
    `${LOCAL_MIGRATION_PATH}/remove-old`,
    handle(async (c) => c.json(await migration().removeOld())),
  );
  app.post(
    `${LOCAL_MIGRATION_PATH}/dismiss`,
    handle((c) => {
      migration().dismiss();
      return noContent(c);
    }),
  );
  app.get(
    `${LOCAL_MOVES_PATH}/preview`,
    handle(async (c) => {
      const { direction } = parseQuery(c, z.object({ direction: MoveDirection }));
      return c.json(await moves().preview(server.boardId, direction));
    }),
  );
  app.post(
    LOCAL_MOVES_PATH,
    handle(async (c) => c.json(await moves().start(server.boardId, await parseBody(c, StartMoveInput)), 201)),
  );
  app.get(
    `${LOCAL_MOVES_PATH}/current`,
    handle((c) => c.json({ move: moves().current() } satisfies { move: MoveView | null })),
  );
  // The owner's browser, back from Cortex with its answer: a navigation, which sends no Origin. The state ties it to a
  // move this server started, and the code is worth nothing without the secret only this server has.
  app.get(MOVE_ALLOWED_PATH, async (c) => {
    try {
      // A migration's yes, by its state; otherwise a move's.
      const migrating = await server.moves().migration?.allowed(c.req.query());
      if (migrating) {
        const back = `<a class="button primary" href="${escapeHtml(`${server.pagePath()}/settings`)}">Back to the board</a>`;
        if (migrating.stage === "cancelled")
          return page(c, 200, "The migration was cancelled", "Nothing changed.", back);
        if (migrating.stage === "failed") {
          return page(c, 200, "The migration didn't start", migrating.error ?? "", back);
        }
        return page(
          c,
          200,
          "The boards are moving into Cortex",
          "Follow it on the board, where the migration screen shows each board.",
          back,
        );
      }
      const move = await moves().allowed(c.req.query());
      if (!move) return page(c, 400, "This move isn't waiting", "Start it again from the board, in Settings.");
      const back = `<a class="button primary" href="${escapeHtml(`${server.pagePath()}/`)}">Back to the board</a>`;
      if (move.stage === "cancelled") return page(c, 200, "The move was cancelled", "Nothing changed.", back);
      if (move.stage === "failed") return page(c, 200, "The move didn't start", move.error ?? "", back);
      return page(
        c,
        200,
        "The board is moving",
        "Follow it on the board, where the move screen shows each step.",
        back,
      );
    } catch (error) {
      return page(c, 502, "The move didn't start", error instanceof Error ? error.message : String(error));
    }
  });
  app.post(
    `${LOCAL_MOVES_PATH}/:id/retry`,
    handle((c) => c.json(moves().retry(idParam(c)))),
  );
  app.post(
    `${LOCAL_MOVES_PATH}/:id/cancel`,
    handle(async (c) => c.json(await moves().cancel(idParam(c)))),
  );
  app.post(
    `${LOCAL_MOVES_PATH}/:id/dismiss`,
    handle((c) => {
      moves().dismiss(idParam(c));
      return noContent(c);
    }),
  );
}

/** A cloud server's side: the owner's question, the trade for a key, and the move API the key opens. */
function registerCortexRoutes(app: Hono, ctx: AppContext, server: BoardScope): void {
  const { signIn, port } = ctx.config;
  const { devices } = ctx.services;
  if (!signIn) return;
  const origin = () => publicOrigin(signIn, port);
  const moves = (): CortexMoves => {
    const cortex = server.moves().cortex;
    if (!cortex) throw new AppError("NOT_FOUND", "This server doesn't move boards");
    return cortex;
  };
  const browserOf = async (c: Context): Promise<Device | null> => {
    // The owner `local` sign-in let in from this computer has no cookie (ADR 0041): at a page, not an agent there.
    const owner = deviceOf(c);
    if (isLocalOwner(owner)) return fromPage(c) ? owner : null;
    const token = await readSessionCookie(c, signIn);
    const device = token ? devices.verify(token) : null;
    return device?.kind === "browser" ? device : null;
  };
  const notTheComputersLink = (c: Context) =>
    page(c, 400, "This link isn't a move's", "A computer makes this link when you move a board. Start again there.");
  const formTo = ["http://127.0.0.1:*"];

  app.get(MOVE_HELLO_PATH, (c) =>
    c.json({ protocol: MOVE_PROTOCOL, schemaVersion: migrationNames().at(-1)! } satisfies MoveHello),
  );

  app.get(MOVE_ALLOW_PATH, async (c) => {
    const request = MoveAllowRequest.safeParse(c.req.query());
    if (!request.success) return notTheComputersLink(c);
    // Signed in or not, the owner is asked: a browser that was signed in already says yes to nothing by itself.
    if (!(await browserOf(c))) {
      const returnTo = `${MOVE_ALLOW_PATH}?${new URLSearchParams(c.req.query()).toString()}`;
      c.header("cache-control", "no-store");
      return c.redirect(`${origin()}${SIGN_IN_PAGE_PATH}?${new URLSearchParams({ returnTo }).toString()}`);
    }
    const { computer, direction, board, deleteOld } = request.data;
    const fields = hidden(request.data);
    const cancel =
      `<form method="post" action="${MOVE_ALLOW_PATH}">${fields}` +
      `<button name="decision" value="cancel">Cancel</button></form>`;
    if (direction === "to-cortex" && request.data.kind === "migration") {
      const names = board.split("\n").filter(Boolean);
      const one = names.length === 1;
      return page(
        c,
        200,
        `Move ${one ? "the board" : `all ${names.length} boards`} of ${computer} here?`,
        `${names.map((name) => `“${name}”`).join(", ")} ` +
          (one
            ? `moves here with all its history and is archived on ${computer}, read-only, until you remove it there. Its tasks`
            : `move here with all their history, one after the other, each archived on ${computer}, read-only, until you remove it there. Their tasks`) +
          ` count as approved by you, except any from an email, and the machines connected to ${computer} are pointed here. Say yes only if you just asked for this on that computer.`,
        `<form method="post" action="${MOVE_ALLOW_PATH}">${fields}` +
          `<button class="primary" name="decision" value="allow">Move ${one ? "it" : "them"} here</button></form>${cancel}`,
        formTo,
      );
    }
    if (direction === "to-cortex") {
      const old = deleteOld === "1" ? `then deleted on ${computer}` : `then archived on ${computer}, read-only`;
      return page(
        c,
        200,
        "Move a board to this Cortex?",
        `“${board}” on ${computer} becomes a new board here, ${old}. Its tasks count as approved by you, except any from an email. Say yes only if you just asked for this on that computer.`,
        `<form method="post" action="${MOVE_ALLOW_PATH}">${fields}` +
          `<button class="primary" name="decision" value="allow">Move the board here</button></form>${cancel}`,
        formTo,
      );
    }
    const open = server.boards.list().filter((b) => b.state === "open");
    if (open.length === 0) return page(c, 400, "No board to move", "Every board here is archived.", cancel, formTo);
    const choices = open
      .map(
        (b, i) =>
          `<li><label><input type="radio" name="cortexBoard" value="${escapeHtml(b.id)}"${i === 0 ? " checked" : ""}> ` +
          `<strong>${escapeHtml(b.name)}</strong>${b.taskCount === null ? "" : `<span class="tag">${b.taskCount} tasks</span>`}</label></li>`,
      )
      .join("");
    const old = deleteOld === "1" ? "then deleted here" : "then archived here, read-only";
    return page(
      c,
      200,
      `Move a board to ${computer}?`,
      `The board you pick becomes a new board on ${computer}, ${old}. Machines connected to it here aren't moved. Say yes only if you just asked for this on that computer.`,
      `<form method="post" action="${MOVE_ALLOW_PATH}">${fields}<ul style="list-style:none;padding:0">${choices}</ul>` +
        `<button class="primary" name="decision" value="allow">Move it to ${escapeHtml(computer)}</button></form>${cancel}`,
      formTo,
    );
  });

  app.post(MOVE_ALLOW_PATH, async (c) => {
    const form = await c.req.parseBody();
    const request = MoveAllowRequest.safeParse(form);
    if (!request.success) return notTheComputersLink(c);
    c.header("cache-control", "no-store");
    const { port: back, state } = request.data;
    if (form.decision !== "allow") return c.redirect(answerUrl(back, { state, error: "cancelled" }), 303);
    const device = await browserOf(c);
    if (!device) return page(c, 403, "Sign in first", `Only the owner's browser can allow a move of a board.`);
    let boardId: string | null = null;
    if (request.data.direction === "from-cortex") {
      const picked = typeof form.cortexBoard === "string" ? form.cortexBoard : "";
      const board = server.boards.list().find((b) => b.id === picked && b.state === "open");
      if (!board) return page(c, 400, "Pick a board", "Go back and pick the board to move.");
      boardId = board.id;
    }
    const code = moves().allow(request.data, { kind: "owner", id: device.id, name: device.name }, boardId);
    return c.redirect(answerUrl(back, { state, code }), 303);
  });

  app.post(MOVE_KEY_PATH, async (c) => {
    c.header("cache-control", "no-store");
    const address = clientAddressOf(c);
    const failures = server.failedSignIns;
    if (failures.exceeded(address)) return c.json({ error: "Too many tries. Wait a minute." }, 429);
    const input = MoveKeyExchange.safeParse(await c.req.json().catch(() => null));
    const key = input.success ? moves().trade(input.data.code, input.data.secret) : null;
    if (!key) {
      failures.failed(address);
      return c.json({ error: "That code is used, expired or not this computer's." }, 400);
    }
    return c.json(key);
  });

  // The move API: each call with the key of the move it names.
  const opened = new WeakMap<Context, MoveRecord>();
  app.use(`${MOVES_PATH}/:id/*`, async (c, next) => {
    const id = c.req.param("id");
    const address = clientAddressOf(c);
    const failures = server.failedSignIns;
    if (failures.exceeded(address)) return c.json({ error: "Too many tries. Wait a minute." }, 429);
    const key = /^Bearer (.+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
    const move = id && key ? moves().opened(id, key) : null;
    if (!move) {
      failures.failed(address);
      return c.json(
        { error: { code: "VALIDATION", message: "This move's key isn't valid, or the move is over" } },
        401,
      );
    }
    opened.set(c, move);
    return next();
  });
  const moveOf = (c: Context): MoveRecord => {
    const move = opened.get(c);
    if (!move) throw new AppError("NOT_FOUND", "No move");
    return move;
  };
  const imagePath = (c: Context) => `${c.req.param("task")}/${c.req.param("file")}`;
  const octets = (c: Context, bytes: Buffer) =>
    c.body(new Uint8Array(bytes), 200, { "content-type": "application/octet-stream" });
  const limit = (maxSize: number) =>
    bodyLimit({ maxSize, onError: (c) => errorResponse(c, new AppError("VALIDATION", "That part is too large")) });

  // The key's guard above runs for `/moves/:id/*`; the status is at `/moves/:id` itself.
  app.get(
    `${MOVES_PATH}/:id`,
    handle((c) => {
      const key = /^Bearer (.+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
      const move = key ? moves().opened(idParam(c), key) : null;
      if (!move) {
        server.failedSignIns.failed(clientAddressOf(c));
        return c.json(
          { error: { code: "VALIDATION", message: "This move's key isn't valid, or the move is over" } },
          401,
        );
      }
      return c.json(moves().status(move));
    }),
  );
  app.post(
    `${MOVES_PATH}/:id/manifest`,
    handle(async (c) => c.json(moves().expect(moveOf(c), await parseBody(c, MoveManifest)))),
  );
  app.put(
    `${MOVES_PATH}/:id/parts/:index`,
    limit(MOVE_PART_BYTES + 1024),
    handle(async (c) => {
      moves().part(moveOf(c), Number(c.req.param("index")), new Uint8Array(await c.req.arrayBuffer()));
      return noContent(c);
    }),
  );
  app.put(
    `${MOVES_PATH}/:id/images/:task/:file`,
    limit(MAX_ATTACHMENT_BYTES * 2),
    handle(async (c) => {
      moves().image(moveOf(c), imagePath(c), new Uint8Array(await c.req.arrayBuffer()));
      return noContent(c);
    }),
  );
  app.post(
    `${MOVES_PATH}/:id/build`,
    handle(async (c) => c.json(await moves().build(moveOf(c)))),
  );
  app.post(
    `${MOVES_PATH}/:id/export`,
    handle(async (c) => c.json(await moves().export(moveOf(c)))),
  );
  app.get(
    `${MOVES_PATH}/:id/parts/:index`,
    handle((c) => octets(c, moves().readPart(moveOf(c), Number(c.req.param("index"))))),
  );
  app.get(
    `${MOVES_PATH}/:id/images/:task/:file`,
    handle((c) => octets(c, moves().readImage(moveOf(c), imagePath(c)))),
  );
  app.post(
    `${MOVES_PATH}/:id${MOVE_JOIN_CODE_PATH}`,
    handle((c) => {
      c.header("cache-control", "no-store");
      return c.json(moves().joinCode(moveOf(c)));
    }),
  );
  app.post(
    `${MOVES_PATH}/:id${MOVE_CHECKOUTS_PATH}`,
    handle(async (c) => c.json(await moves().checkouts(moveOf(c)))),
  );
  app.post(
    `${MOVES_PATH}/:id/commit`,
    handle(async (c) => c.json(await moves().commit(moveOf(c)))),
  );
  app.post(
    `${MOVES_PATH}/:id/cancel`,
    handle(async (c) => {
      const { why } = await parseBody(c, z.object({ why: z.string().max(500).default("The computer cancelled it") }));
      return c.json(
        await moves().cancel(moveOf(c), why === "cancelled" ? `${BRAND.name} on the computer cancelled it` : why),
      );
    }),
  );
}
