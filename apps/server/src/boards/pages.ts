import { splitPagePath } from "@repo/contracts";
import type { Hono } from "hono";
import { getPath } from "hono/utils/url";
import type { BoardScope } from "./types.ts";

// Where the pages of a board are: under its name, which its id leads to (docs/features/boards.md#addresses).

/** Paths a program calls. Anything else is a page of the web app, or one of its files. */
const isProgramPath = (path: string): boolean =>
  /^\/(?:api|mcp|events|fleet|machine|auth|oauth|moves|server-moves|\.well-known)(?:\/|$)/.test(path) ||
  /\.[a-z0-9]+$/i.test(path);

/**
 * Whether a request opens a page. By its path as the guard and the routes read it, decoded: `/%61uth` is the sign-in page to them, which is
 * open to anybody, so it is no page here.
 */
export const opensPage = (request: Request): boolean =>
  (request.method === "GET" || request.method === "HEAD") && !isProgramPath(splitPagePath(getPath(request)).path);

export const movedTo = (to: string): Response =>
  // Not for good: archiving, restoring and renaming a board move its pages.
  new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store" } });

/** `path` with one slash in front: two would be the address of another site. */
export const pathOnly = (path: string): string => path.replace(/^\/+/, "/");

/**
 * Sends a page of the board opened by its id, or by its name in capitals, on to where it is. Behind the guard, unlike
 * what the front sends on (front.ts): the answer has the board's name in it, or says that a board has that name.
 */
export function registerPageAddress(
  app: Hono,
  { boardId, pageAddress, projectMoves }: Pick<BoardScope, "boardId" | "pageAddress" | "projectMoves">,
): void {
  app.use("*", async (c, next) => {
    if (!opensPage(c.req.raw)) return next();
    const url = new URL(c.req.url);
    const { board, path } = splitPagePath(url.pathname);
    // A task whose project moved on to another board since opens there.
    const task = url.searchParams.get("task");
    const now = task ? projectMoves().whereIs(boardId, task)?.now : null;
    if (now) return movedTo(now.path);
    const base = pageAddress();
    if (base === (board === null ? "" : `/b/${board}`)) return next();
    return movedTo(`${base}${pathOnly(path)}${url.search}`);
  });
}
