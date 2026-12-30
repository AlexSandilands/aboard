import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import { formatHex } from "culori";
import type { Plugin } from "vite";
import { BRAND } from "../../packages/contracts/src/brand.ts";
import { APPLE_ICON_PATH, MANIFEST_ICONS, MANIFEST_PATH } from "../../packages/contracts/src/webAppFiles.ts";
import defaultThemePaint from "./src/theme/defaultThemePaint.json" with { type: "json" };

const ICON_SOURCE = fileURLToPath(new URL("./public/favicons/a-card.svg", import.meta.url));
const APPLE_ICON_SIZE = 180;
/** How far the maskable icon's edges are moved out, in the drawing's units, so that the "A" stays in the circle Android may cut. */
const MASKABLE_MARGIN = 3;

/** The splash screen and the bars around the app until its page has loaded and says its own theme's (useTheme.ts). */
const background = formatHex(defaultThemePaint.dark.background);

/** One install for the whole server: `/` leads to the default board, and every board and the sign-in are below it. */
export const manifest = {
  id: "/",
  name: BRAND.name,
  short_name: BRAND.name,
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: background,
  theme_color: background,
  icons: MANIFEST_ICONS.map(({ path, size, purpose }) => ({
    src: path,
    sizes: `${size}x${size}`,
    type: "image/png",
    purpose,
  })),
};

const TILE = /<rect [^>]*fill="(#[0-9a-f]{6})"/i;
const VIEW_BOX = 'viewBox="0 0 32 32"';

/** Draws the app's icon as a PNG. `filled` has no transparent corners, and `margin` leaves room around the drawing. */
function drawIcon(size: number, { filled = false, margin = 0 } = {}): Buffer {
  const svg = readFileSync(ICON_SOURCE, "utf8");
  const tile = TILE.exec(svg)?.[1];
  if (!tile || !svg.includes(VIEW_BOX))
    throw new Error(`${ICON_SOURCE} has no 32 × 32 view box with a background tile`);
  const side = 32 + 2 * margin;
  return new Resvg(svg.replace(VIEW_BOX, `viewBox="${-margin} ${-margin} ${side} ${side}"`), {
    fitTo: { mode: "width", value: size },
    ...(filled ? { background: tile } : {}),
  })
    .render()
    .asPng();
}

interface InstallFile {
  type: string;
  body: string | Buffer;
}

/** The manifest and every icon, by the path each is served at. */
export function installFiles(): Map<string, InstallFile> {
  const png = (body: Buffer): InstallFile => ({ type: "image/png", body });
  return new Map<string, InstallFile>([
    [MANIFEST_PATH, { type: "application/manifest+json", body: JSON.stringify(manifest) }],
    // iOS rounds the corners itself and paints transparent ones black.
    [APPLE_ICON_PATH, png(drawIcon(APPLE_ICON_SIZE, { filled: true }))],
    ...MANIFEST_ICONS.map(({ path, size, purpose }) => {
      const maskable = purpose === "maskable";
      return [path, png(drawIcon(size, maskable ? { filled: true, margin: MASKABLE_MARGIN } : {}))] as const;
    }),
  ]);
}

/** Writes them into the build, and serves them while developing. */
export function installable(): Plugin {
  return {
    name: "installable",
    generateBundle() {
      for (const [path, { body }] of installFiles()) {
        this.emitFile({ type: "asset", fileName: path.slice(1), source: body });
      }
    },
    configureServer({ middlewares }) {
      let files: ReturnType<typeof installFiles> | undefined;
      middlewares.use((req, res, next) => {
        const path = req.url?.split("?")[0] ?? "";
        if (path !== MANIFEST_PATH && !path.startsWith("/icons/")) return next();
        const file = (files ??= installFiles()).get(path);
        if (!file) return next();
        res.setHeader("content-type", file.type).end(file.body);
      });
    },
  };
}
