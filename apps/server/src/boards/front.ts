import { BRAND, FLEET_CONNECT_PATH, FLEET_JOIN_PATH, JoinInput, SESSION_PATH, splitPagePath } from "@repo/contracts";
import type { Hono } from "hono";
import { guardedApp, registerSignIn, type GuardedBy } from "../app.ts";
import { AppError } from "../errors.ts";
import { errorResponse, handle } from "../http/respond.ts";
import { registerBoardRoutes } from "../http/routes/boards.ts";
import { registerCommandRoutes } from "../http/routes/commands.ts";
import { registerDeviceRoutes, sessionOf } from "../http/routes/devices.ts";
import { createConnectorAccess } from "../services/access/connectorAccess.ts";
import { createDevicesService } from "../services/access/devices.ts";
import { createPasskeysService } from "../services/access/passkeys.ts";
import { sessionMark } from "../signInConfig.ts";
import type { BoardFetch, BoardHost } from "./host.ts";
import { movedTo, opensPage, pathOnly, registerPageAddress } from "./pages.ts";

// The door of a server with boards (ADR 0033): it reads which board a request is for and hands it to that board's app,
// which has the guard. Nothing is answered here but where a page has moved to, by the ids of boards alone: it says nothing
// about a board to somebody who isn't signed in. Going on to a board's name is behind the guard (pages.ts).

const NO_SUCH_BOARD = "There is no such board here. It may have been deleted.";

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function createFront(host: BoardHost, withWeb: (app: Hono) => BoardFetch): BoardFetch {
  /** Addresses of no board: one app for all of them, as what it says doesn't depend on which. */
  const unknown = withWeb(createClosedApp(host, { id: "", why: NO_SUCH_BOARD }));
  const nowhere = createNowhereApp(host);
  const of = (id: string): BoardFetch => host.fetchOf(id) ?? unknown;

  /** Where a page without a board in its address belongs when that isn't the board the address opens; null when it is. */
  const pageElsewhere = (url: URL): string | null => {
    const first = host.first();
    const task = url.searchParams.get("task");
    const holder =
      task && UUID.test(task)
        ? host.readable().find(({ ctx }) => {
            try {
              return ctx.services.tasks.resolveId(task) !== "";
            } catch {
              return false;
            }
          })?.id
        : undefined;
    // A link to a task by its number is from when there was one board, or is the first board's: the others' have theirs.
    // One whose project moved on to another board since goes to the page of its task there.
    if (task && !holder && first) {
      const now = host.projectMoves.whereIs(first.id, task)?.now;
      if (now) return now.path;
    }
    const board = holder ?? (task && first ? first.id : host.defaultId());
    const base = host.scope(board).pagePath();
    return base === "" ? null : `${base}${url.pathname}${url.search}`;
  };

  return async (request, env) => {
    const url = new URL(request.url);
    const { board: named, path } = splitPagePath(url.pathname);
    const page = opensPage(request);
    // Only a page goes by a board's name: what a program calls keeps its id, which a rename doesn't change.
    const board = named && page ? (host.atAddress(named) ?? named) : named;
    if (board && board !== named) return of(board)(request, env);
    // A page that was open when its board was deleted still asks there, and is told of the others.
    if (board && !page && !host.isId(board)) return nowhere.fetch(request, env);
    if (board) {
      // The first board's pages have no board in their address, so that its links and what a browser keeps stay as they
      // were.
      if (page && host.first()?.id === board && host.scope(board).pagePath() === "") {
        return movedTo(`${pathOnly(path)}${url.search}`);
      }
      // A task whose project moved on to another board since opens there.
      const task = page ? url.searchParams.get("task") : null;
      const now = task ? host.projectMoves.whereIs(board, task)?.now : null;
      if (now) return movedTo(now.path);
      return of(board)(request, env);
    }
    if (page) {
      const elsewhere = pageElsewhere(url);
      if (elsewhere) return movedTo(elsewhere);
    }
    // Agents reach every board here, so one that is gone must not take the others with it (mcp/boardRouting.ts).
    if (path === "/mcp") return of(host.readable()[0]?.id ?? host.defaultId())(request, env);
    // A machine works for one board and is told the server's address: what it brings says which board's it is.
    if (path === FLEET_CONNECT_PATH) {
      const token = /^Bearer (.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      return of((token && host.boardOfCredential(token)) ?? host.defaultId())(request, env);
    }
    if (path === FLEET_JOIN_PATH && request.method === "POST" && host.several()) {
      // Read from a copy. What is too long for a code is the board's to refuse.
      const length = Number(request.headers.get("content-length") ?? Number.NaN);
      const input =
        length <= 4096
          ? JoinInput.safeParse(
              await request
                .clone()
                .json()
                .catch(() => null),
            )
          : null;
      return of((input?.success && host.boardOfJoinCode(input.data.code)) || host.defaultId())(request, env);
    }
    return of(host.defaultId())(request, env);
  };
}

/** What guards an app that is no board's: the server's own devices and sign-in. */
function guardedByServer(host: BoardHost): GuardedBy {
  const { config } = host;
  const core = { server: host.store, now: () => new Date() };
  const devices = createDevicesService(core, { sessionMark: config.signIn ? sessionMark(config.signIn) : null });
  return {
    config,
    devices,
    failedSignIns: host.failedSignIns,
    appSignIns: host.appSignIns,
    cliSignIns: host.cliSignIns,
    connectorAccess: createConnectorAccess(core, devices),
    passkeys: createPasskeysService(core, { rpName: BRAND.name }),
    devicesRefusal: (change) => host.serverMoves?.devicesRefusal(change) ?? null,
  };
}

/**
 * What a program finds under a board's name, or under what is no board's: nothing. Not even what the whole server
 * answers, such as its boards and devices, or something would come to depend on a name. Behind the guard, so that a
 * stranger can't try names here.
 */
function createNowhereApp(host: BoardHost): Hono {
  const app = guardedApp(guardedByServer(host));
  app.all("*", (c) => errorResponse(c, new AppError("NOT_FOUND", NO_SUCH_BOARD)));
  return app;
}

/**
 * The app of an address whose board can't be read: it was deleted, or couldn't be opened. Behind the same guard, with
 * the same sign-in, it still lists the server's boards, so the web app can say what is wrong and lead to the others.
 */
export function createClosedApp(host: BoardHost, { id, why }: { id: string; why: string }): Hono {
  const { config } = host;
  const by = guardedByServer(host);
  const { devices, connectorAccess, passkeys } = by;
  const app = guardedApp(by);
  if (id) {
    registerPageAddress(app, {
      boardId: id,
      pageAddress: () => host.scope(id).pageAddress(),
      projectMoves: () => host.projectMoves,
    });
  }
  registerSignIn(app, by);
  registerBoardRoutes(app, { config, server: { boardId: id, boards: host } });
  app.get(
    SESSION_PATH,
    handle((c) => c.json(sessionOf(c, config, devices, () => host.commands.waiting()))),
  );
  registerDeviceRoutes(app, {
    config,
    devices,
    machines: host.machines,
    credentialRevoked: host.credentialRevoked,
    // A board that can't be read has no Fleet to tell this computer's runner by: its credential says the rest.
    trustOf: (deviceId) => devices.trustOf(deviceId),
    redirectOf: (deviceId) => connectorAccess.redirectOf(deviceId),
    passkeys,
    commandAsks: () => host.commands.waiting(),
    refusal: (change) => host.serverMoves?.devicesRefusal(change) ?? null,
    revoked: () => host.serverMoves?.revoked(),
  });
  // A command may be what gets the board back, and the asks shown above are answered from here too.
  registerCommandRoutes(app, {
    commands: () => host.commands,
    bringing: () => host.bringing,
    devices,
    serverMoves: () => host.serverMoves,
    credentialRevoked: host.credentialRevoked,
  });
  for (const path of ["/api/*", "/mcp", "/mcp/*", "/events", "/fleet/*"]) {
    app.all(path, (c) => errorResponse(c, new AppError(id ? "CONFLICT" : "NOT_FOUND", why)));
  }
  return app;
}
