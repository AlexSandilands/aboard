import { readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Context, Hono } from "hono";

/** Where index.html says which board it is of: empty as built, as only the server knows. */
const BOARD_META = '<meta name="board" content="" />';

/**
 * Without a Cache-Control header Chromium guesses a freshness lifetime from Last-Modified and reuses its cached
 * index.html without asking, so after an update the window loads the old page and its old bundles. Vite's hashed
 * assets never change under the same name; everything else (index.html, favicons) is revalidated on each load.
 */
function staticHeaders(root: string) {
  return (path: string, c: Context): void => {
    const [dir, ...rest] = relative(root, path).split(sep);
    const hashed = dir === "assets" && rest.length > 0;
    c.header("Cache-Control", hashed ? "public, max-age=31536000, immutable" : "no-cache");
    // On the plain copy too, or a cache in between would keep that one for everybody.
    c.header("Vary", "Accept-Encoding");
  };
}

/**
 * Serves the built web app from `root`. Its files go out compressed to whoever takes that, from the copies its build
 * made beside them (`compressedCopies` in apps/web/vite.config.ts). Every page is index.html with the id of its `board` in it, null for an
 * address that is no board's: the address has only the board's name, and the page asks for its tasks before its script has loaded.
 */
export function serveWebApp(app: Hono, root: string, board: string | null): void {
  const page = async (c: Context, next: () => Promise<void>) => {
    const html = await readFile(join(root, "index.html"), "utf8").catch(() => null);
    if (html === null) return next();
    c.header("Cache-Control", "no-cache");
    return c.html(board ? html.replace(BOARD_META, BOARD_META.replace('""', `"${board}"`)) : html);
  };
  app.get("/", page);
  app.get("/index.html", page);
  app.use("/*", serveStatic({ root, precompressed: true, onFound: staticHeaders(root) }));
  // SPA fallback for client-side routes.
  app.get("*", page);
}
