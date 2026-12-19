import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin, ProxyOptions } from "vite";
import { defineConfig } from "vitest/config";
import { BRAND, brandEnv, storageKey } from "../../packages/contracts/src/brand.ts";
import { DEFAULT_CORTEX_PORT, DEFAULT_WEB_PORT } from "../../packages/contracts/src/desktop.ts";
import defaultThemePaintSnapshot from "./src/theme/defaultThemePaint.json" with { type: "json" };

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
 * checked-in copy (themeState.logic.test.ts keeps it equal to buildPaintSnapshot's) so the config loads no app code.
 */
const defaultThemePaint = JSON.stringify(defaultThemePaintSnapshot);

/**
 * Fills placeholders in index.html: `%BRAND_NAME%`, `%STORAGE_KEY(name)%` for `storageKey("name")` and
 * `%DEFAULT_THEME_PAINT%`.
 */
function brandHtml(): Plugin {
  return {
    name: "brand-html",
    transformIndexHtml: {
      order: "pre",
      handler: (html) =>
        html
          .replaceAll("%BRAND_NAME%", BRAND.name)
          .replaceAll("%DEFAULT_THEME_PAINT%", defaultThemePaint)
          .replace(/%STORAGE_KEY\(([a-z-]+)\)%/g, (_match, name: string) => storageKey(name)),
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
  plugins: [brandHtml(), react(), tailwindcss()],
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
      "^/b/[a-z0-9]{8}/(api|mcp)(/|\\?|$)": { target, changeOrigin },
      "^/b/[a-z0-9]{8}/events": events,
    },
  },
  test: {
    environment: "node",
    // The files share one module graph per worker rather than re-importing React and the board's modules for
    // each, which halves the suite. A file that leaves module state behind for the next would break this.
    isolate: false,
    // So shared stores start each test as they were made.
    setupFiles: ["src/test/resetStores.ts"],
  },
});
