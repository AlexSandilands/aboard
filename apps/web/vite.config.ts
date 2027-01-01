import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin, ProxyOptions, Rolldown } from "vite";
import { defineConfig } from "vitest/config";
import { boardAtAddress, splitPagePath, type BoardList } from "../../packages/contracts/src/boards.ts";
import { BRAND, brandEnv, storageKey } from "../../packages/contracts/src/brand.ts";
import { DEFAULT_CORTEX_PORT, DEFAULT_WEB_PORT } from "../../packages/contracts/src/desktop.ts";
import { APPLE_ICON_PATH, MANIFEST_PATH } from "../../packages/contracts/src/webAppFiles.ts";
import { recorded } from "../../scripts/check/recording.ts";
import { testWorkers } from "../../scripts/test-workers.ts";
import { installable } from "./installFiles.ts";
import defaultThemePaintSnapshot from "./src/theme/defaultThemePaint.json" with { type: "json" };

const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);

// This computer's Cortex, which `pnpm dev` runs (scripts/dev.ts moves it with `PORT` or `CORTEX_PORT` alike); the
// sandbox sets `PORT` to its own.
const env = process.env;
const serverPort = Number(env[brandEnv("PORT")] || env[brandEnv("CORTEX_PORT")] || DEFAULT_CORTEX_PORT);
const target = `http://127.0.0.1:${serverPort}`;
// Cortex's guard reads the same variable to let this port's Host and Origin through, so the page here can write.
const webPort = Number(env[brandEnv("WEB_PORT")] ?? DEFAULT_WEB_PORT);
/**
 * `pnpm sandbox --live`: this Vite on a port of its own before the user's real Cortex, which answers its own Host and
 * Vite's usual port only. Sent with the server's Host, the page reads; its Origin, this port, still keeps it from writing.
 */
const changeOrigin = env[brandEnv("SANDBOX_LIVE")] === "1";

/**
 * The default theme's paint snapshot, for the boot script to paint a new browser with before the app loads. It is a
 * checked-in copy (theme/themeCopies.test.ts keeps it equal to buildPaintSnapshot's) so the config loads no app code.
 */
const defaultThemePaint = JSON.stringify(defaultThemePaintSnapshot);

/**
 * Fills placeholders in index.html: `%BRAND_NAME%`, `%STORAGE_KEY(name)%` for `storageKey("name")`,
 * `%DEFAULT_THEME_PAINT%`, `%MANIFEST_PATH%` and `%APPLE_ICON_PATH%`.
 */
function brandHtml(): Plugin {
  return {
    name: "brand-html",
    transformIndexHtml: {
      order: "pre",
      handler: (html) =>
        html
          .replaceAll("%BRAND_NAME%", BRAND.name)
          .replaceAll("%MANIFEST_PATH%", MANIFEST_PATH)
          .replaceAll("%APPLE_ICON_PATH%", APPLE_ICON_PATH)
          .replaceAll("%DEFAULT_THEME_PAINT%", defaultThemePaint)
          .replace(/%STORAGE_KEY\(([a-z-]+)\)%/g, (_match, name: string) => storageKey(name)),
    },
  };
}

/** Where index.html says which board it is of (apps/server/src/http/webApp.ts). */
const BOARD_META = '<meta name="board" content="" />';

/**
 * Writes the board in the page as the server does, for the pages Vite serves: an address has the board's name, and the page goes by its
 * id. A server that can't be asked, or wants a sign-in, leaves it empty, and the page asks for itself.
 */
function boardInPage(): Plugin {
  const fill = async (html: string, url: string): Promise<string> => {
    const { board: named } = splitPagePath(new URL(url, target).pathname);
    if (!named) return html;
    const list = await fetch(`${target}/api/boards`)
      .then((res) => (res.ok ? (res.json() as Promise<BoardList>) : null))
      .catch(() => null);
    const board = list && boardAtAddress(list.boards, named);
    return board ? html.replace(BOARD_META, BOARD_META.replace('""', `"${board.id}"`)) : html;
  };
  return {
    name: "board-in-page",
    transformIndexHtml: (html, { originalUrl }) => (originalUrl ? fill(html, originalUrl) : html),
    configurePreviewServer({ config, middlewares }) {
      middlewares.use((req, res, next) => {
        const url = req.originalUrl ?? "/";
        const { board, path } = splitPagePath(new URL(url, target).pathname);
        if (!board || /^\/(?:api|mcp|events)(?:\/|$)/.test(path)) return next();
        readFile(resolve(config.root, config.build.outDir, "index.html"), "utf8")
          .then((html) => fill(html, url))
          .then((html) => res.setHeader("content-type", "text/html; charset=utf-8").end(html), next);
      });
    },
  };
}

/** What is loaded on its own when first used, and fetched ahead once the page is idle: src/lib/idlePreload.ts. */
const IDLE_CHUNKS = [
  "components/list/ListView.tsx",
  "components/settings/fleet/SetUpCheckoutDialog.tsx",
  "components/filter/filterPanels.module.ts",
  "components/settings/settingsWindow.ts",
  "components/stats/StatsPage.tsx",
  "components/social/SocialFeedPage.tsx",
  "components/sail/RunHistory.tsx",
  "components/handoff/PlanTasksDialog.tsx",
  "components/handoff/T3LaunchDialog.tsx",
  "components/handoff/SessionLaunchDialog.tsx",
  "components/sail/StartTasksDialog.tsx",
  "components/commands/CommandAskDialog.tsx",
  "components/editor/richEditor.module.ts",
];

/**
 * The most the page may load before it shows, in KB before compression: its script with all it imports, and its styles.
 * The build fails over it, in CI too. Before raising it, see whether what grew can load when it is first used
 * (`lazyRouteComponent`, `import()`, and `IDLE_CHUNKS` if it has to open while the board is offline).
 */
const FIRST_DOWNLOAD_KB = 2_830;

type Bundle = Rolldown.OutputBundle;
const chunksOf = (bundle: Bundle) => Object.values(bundle).filter((file) => file.type === "chunk");

/** The scripts these load, their own included, by file name. Not what they load later with `import()`. */
function reach(bundle: Bundle, from: Rolldown.OutputChunk[], seen = new Set<string>()): Set<string> {
  for (const chunk of from) {
    if (seen.has(chunk.fileName)) continue;
    seen.add(chunk.fileName);
    const imported = chunksOf(bundle).filter((other) => chunk.imports.includes(other.fileName));
    reach(bundle, imported, seen);
  }
  return seen;
}

const firstScripts = (bundle: Bundle) =>
  reach(
    bundle,
    chunksOf(bundle).filter((chunk) => chunk.isEntry),
  );

/** Names the scripts of `IDLE_CHUNKS`, and what they import beyond the first download, in a `<meta>` of index.html. */
function idleChunks(): Plugin {
  return {
    name: "idle-chunks",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler: (html, { bundle = {} }) => {
        const idle = IDLE_CHUNKS.map((path) => {
          const found = chunksOf(bundle).find((chunk) =>
            Object.keys(chunk.modules).some((id) => id.endsWith(`/src/${path}`)),
          );
          if (!found) throw new Error(`IDLE_CHUNKS names ${path}, which is in no script of the build`);
          return found;
        });
        const first = firstScripts(bundle);
        const content = [...reach(bundle, idle)].filter((file) => !first.has(file)).map((file) => `/${file}`);
        return {
          html,
          tags: [{ tag: "meta", attrs: { name: "idle-preload", content: content.join(" ") }, injectTo: "head" }],
        };
      },
    },
  };
}

/** Fails the build when the first download grows past `FIRST_DOWNLOAD_KB`. */
function firstDownloadLimit(): Plugin {
  return {
    name: "first-download-limit",
    apply: "build",
    // Once written: the scripts have been minified by then.
    writeBundle(_options, bundle) {
      const entries = chunksOf(bundle).filter((chunk) => chunk.isEntry);
      const first = firstScripts(bundle);
      const styles = new Set(entries.flatMap((chunk) => [...(chunk.viteMetadata?.importedCss ?? [])]));
      let bytes = 0;
      for (const file of Object.values(bundle)) {
        if (file.type === "chunk" && first.has(file.fileName)) bytes += Buffer.byteLength(file.code);
        if (file.type === "asset" && styles.has(file.fileName)) bytes += Buffer.byteLength(file.source);
      }
      const kb = Math.round(bytes / 1024);
      if (this.environment.config.build.minify !== false && kb > FIRST_DOWNLOAD_KB) {
        this.error(
          `The first download is ${kb} KB, over the ${FIRST_DOWNLOAD_KB} KB of FIRST_DOWNLOAD_KB (vite.config.ts)`,
        );
      }
      this.info(`first download: ${kb} KB of ${FIRST_DOWNLOAD_KB}`);
    },
  };
}

const COMPRESSIBLE = /\.(?:js|css|svg|json|txt|webmanifest)$/;
/** Below this a file fits in a packet either way. */
const COMPRESS_FROM_BYTES = 1024;

/**
 * Writes a `.br` and a `.gz` copy beside every file of the build that gets smaller by it, for the server to send to a
 * browser that takes one (apps/server/src/http/webApp.ts). Made here, once, as it takes
 * seconds: too long for a request to wait for. They are part of the build, so whatever ships it ships them. Not of
 * index.html, which the server writes a board into.
 */
function compressedCopies(): Plugin {
  let outDir = "";
  let written = false;
  const copy = async (path: string) => {
    const file = await readFile(path);
    if (file.length < COMPRESS_FROM_BYTES) return;
    await Promise.all([
      brotli(file, {
        params: { [constants.BROTLI_PARAM_QUALITY]: 10, [constants.BROTLI_PARAM_SIZE_HINT]: file.length },
      }).then((br) => writeFile(`${path}.br`, br)),
      gzipped(file, { level: constants.Z_BEST_COMPRESSION }).then((gz) => writeFile(`${path}.gz`, gz)),
    ]);
  };
  return {
    name: "compressed-copies",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    writeBundle() {
      written = true;
    },
    // Last, so the files of public/ are there too.
    async closeBundle() {
      if (!written) return;
      const files = await readdir(outDir, { recursive: true });
      await Promise.all(files.filter((file) => COMPRESSIBLE.test(file)).map((file) => copy(join(outDir, file))));
    },
  };
}

const events: ProxyOptions = {
  target,
  changeOrigin,
  // When the dev server restarts mid-stream the proxy logs the reset but leaves the browser's side
  // open, so EventSource never notices and the board goes stale. Drop it so the client reconnects.
  configure: (proxy) => {
    proxy.on("error", (_error, _req, res) => {
      res.destroy();
    });
  },
};

export default defineConfig({
  plugins: [
    brandHtml(),
    installable(),
    boardInPage(),
    idleChunks(),
    firstDownloadLimit(),
    compressedCopies(),
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: { "~": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  server: {
    host: "127.0.0.1",
    port: webPort,
    strictPort: true,
    proxy: {
      "/api": { target, changeOrigin },
      "/mcp": { target, changeOrigin },
      "/events": events,
      // The same of a board that isn't the server's first one.
      "^/b/[^/]+/(api|mcp)(/|\\?|$)": { target, changeOrigin },
      "^/b/[^/]+/events": events,
    },
  },
  test: recorded({
    environment: "node",
    // The files share one module graph per worker rather than re-importing React and the board's modules for
    // each, which halves the suite. A file that leaves module state behind for the next would break this.
    isolate: false,
    // So no file's mocks and fake globals reach the next, and shared stores start each test as they were made.
    setupFiles: ["src/test/afterFile.ts", "src/test/resetStores.ts"],
    ...testWorkers(),
  }),
});
