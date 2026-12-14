import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin, ProxyOptions } from "vite";
import { defineConfig } from "vitest/config";
import { BRAND, brandEnv, storageKey } from "../../packages/contracts/src/brand.ts";
import defaultThemePaintSnapshot from "./src/theme/defaultThemePaint.json" with { type: "json" };

const serverPort = Number(process.env[brandEnv("PORT")] ?? 4317);
const target = `http://127.0.0.1:${serverPort}`;
// The server's Origin guard reads the same variable, so Vite on another port can still write.
const webPort = Number(process.env[brandEnv("WEB_PORT")] ?? 5317);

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
  changeOrigin: false,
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
      "/api": { target, changeOrigin: false },
      "/mcp": { target, changeOrigin: false },
      "/events": events,
      // The same of a board that isn't the server's first one.
      "^/b/[a-z0-9]{8}/(api|mcp)(/|\\?|$)": { target, changeOrigin: false },
      "^/b/[a-z0-9]{8}/events": events,
    },
  },
  test: {
    environment: "node",
    // The files share one module graph per worker rather than re-importing React and the board's modules for
    // each, which halves the suite. A file that leaves module state behind for the next would break this.
    isolate: false,
  },
});
