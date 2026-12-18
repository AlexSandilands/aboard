import {
  BRAND,
  FLEET_CONNECT_PATH,
  FLEET_JOIN_PATH,
  JoinInput,
  SESSION_PATH,
  splitBoardPath,
  type SessionInfo,
} from "@repo/contracts";
import type { Hono } from "hono";
import { guardedApp, registerSignIn, type GuardedBy } from "../app.ts";
import { AppError } from "../errors.ts";
import { deviceOf, isLocalOwner } from "../http/caller.ts";
import { errorResponse, handle } from "../http/respond.ts";
import { registerBoardRoutes } from "../http/routes/boards.ts";
import { registerDeviceRoutes } from "../http/routes/devices.ts";
import { createConnectorAccess } from "../services/connectorAccess.ts";
import { createDevicesService } from "../services/devices.ts";
import { createPasskeysService } from "../services/passkeys.ts";
import type { BoardFetch, BoardHost } from "./host.ts";

// The door of a server with boards (ADR 0033): it reads which board a request is for and hands it to that board's app,
// which has the guard. Nothing is answered here but where a page has moved to, and that says nothing about a board.

/** Paths a program calls. Anything else is a page of the web app, or one of its files. */
const isProgramPath = (path: string): boolean =>
  /^\/(?:api|mcp|events|fleet|machine|auth|oauth|moves|server-moves|\.well-known)(?:\/|$)/.test(path) ||
  /\.[a-z0-9]+$/i.test(path);

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const moved = (to: string): Response =>
  // Not for good: archiving and restoring a board move its pages.
  new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store" } });

export function createFront(host: BoardHost, withWeb: (app: Hono) => BoardFetch): BoardFetch {
  /** Addresses of no board: one app for all of them, as what it says doesn't depend on which. */
  const unknown = withWeb(
    createClosedApp(host, { id: "", why: "There is no such board here. It may have been deleted." }),
  );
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
    const { board, path } = splitBoardPath(url.pathname);
    const opensPage = (request.method === "GET" || request.method === "HEAD") && !isProgramPath(path);
    if (board) {
      // The first board's pages have no board in their address, so that its links and what a browser keeps stay as they
      // were.
      if (opensPage && host.first()?.id === board && host.scope(board).pagePath() === "") {
        // One slash in front: two would be the address of another site.
        return moved(`${path.replace(/^\/+/, "/")}${url.search}`);
      }
      // A task whose project moved on to another board since opens there.
      const task = opensPage ? url.searchParams.get("task") : null;
      const now = task ? host.projectMoves.whereIs(board, task)?.now : null;
      if (now) return moved(now.path);
      return of(board)(request, env);
    }
    if (opensPage) {
      const elsewhere = pageElsewhere(url);
      if (elsewhere) return moved(elsewhere);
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

/**
 * The app of an address whose board can't be read: it was deleted, or couldn't be opened. Behind the same guard, with
 * the same sign-in, it still lists the server's boards, so the web app can say what is wrong and lead to the others.
 */
export function createClosedApp(host: BoardHost, { id, why }: { id: string; why: string }): Hono {
  const { config } = host;
  const core = { server: host.store, now: () => new Date() };
  const devices = createDevicesService(core);
  const connectorAccess = createConnectorAccess(core, devices);
  const passkeys = createPasskeysService(core, { rpName: BRAND.name });
  const by: GuardedBy = {
    config,
    devices,
    failedSignIns: host.failedSignIns,
    appSignIns: host.appSignIns,
    connectorAccess,
    passkeys,
    devicesRefusal: (change) => host.serverMoves?.devicesRefusal(change) ?? null,
  };
  const app = guardedApp(by);
  registerSignIn(app, by);
  registerBoardRoutes(app, { config, server: { boardId: id, boards: host } });
  app.get(
    SESSION_PATH,
    handle((c) => {
      const device = deviceOf(c)!;
      return c.json({
        device,
        owner: device.kind === "browser",
        local: isLocalOwner(device),
        signIn: config.signIn?.provider.kind ?? null,
      } satisfies SessionInfo);
    }),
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
    refusal: (change) => host.serverMoves?.devicesRefusal(change) ?? null,
    revoked: (credential) => host.serverMoves?.revoked(credential),
  });
  for (const path of ["/api/*", "/mcp", "/mcp/*", "/events", "/fleet/*"]) {
    app.all(path, (c) => errorResponse(c, new AppError(id ? "CONFLICT" : "NOT_FOUND", why)));
  }
  return app;
}
