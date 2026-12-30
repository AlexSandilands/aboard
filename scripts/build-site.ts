/**
 * Builds the public page at the product's own domain into `site/dist/` (docs/features/website.md):
 * `site/index.html` with its `{{placeholders}}` filled in, so that the name and links stay in the root package.json,
 * and the icons drawn from the app's.
 *
 *   node scripts/build-site.ts
 */
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import pkg from "../package.json" with { type: "json" };
import { BRAND, BRAND_REPOSITORY } from "../packages/contracts/src/brand.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const ICON_SOURCE = "apps/web/public/favicons/a-card.svg";
/** Google's favicon service asks for a square icon of 48 px or a multiple of it. */
const PNG_SIZES = [48, 96, 192];
const ICO_SIZES = [16, 32, 48];
const APPLE_ICON_SIZE = 180;

/** Files published as they are, by the name each is published under. */
const COPIES = {
  "robots.txt": "site/robots.txt",
  "demo.avif": ".github/assets/demo.avif",
  "still.webp": ".github/assets/task-panel.webp",
};

/** The demo and its alt text are the README's, so re-recording it updates both. */
function demoAlt(): string {
  const alt = /<img src="\.github\/assets\/demo\.avif" alt="([^"]+)"/.exec(
    readFileSync(join(root, "README.md"), "utf8"),
  )?.[1];
  if (!alt) throw new Error("README.md no longer shows .github/assets/demo.avif with an alt text");
  return alt;
}

export function siteValues(): Record<string, string> {
  if (!BRAND_REPOSITORY) throw new Error("package.json's repository isn't on GitHub");
  return {
    name: BRAND.name,
    description: pkg.description,
    repository: `https://github.com/${BRAND_REPOSITORY.owner}/${BRAND_REPOSITORY.repo}`,
    siteUrl: pkg.siteUrl,
    demoAlt: demoAlt(),
  };
}

const escapeHtml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** Fills each `{{key}}` with its value, escaped for HTML. A placeholder with no value is an error, never left in. */
export function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(.*?)\}\}/g, (placeholder, key: string) => {
    const value = Object.hasOwn(values, key) ? values[key] : undefined;
    if (value === undefined) throw new Error(`No value for ${placeholder}`);
    return escapeHtml(value);
  });
}

/** An .ico holding PNG images, as every current browser reads it: a directory, then the images. */
export function ico(images: { size: number; png: Buffer }[]): Buffer {
  const directory = Buffer.alloc(6 + 16 * images.length);
  directory.writeUInt16LE(1, 2); // type: icon
  directory.writeUInt16LE(images.length, 4);
  let offset = directory.length;
  images.forEach(({ size, png }, index) => {
    const entry = 6 + 16 * index;
    directory.writeUInt8(size % 256, entry); // width, 0 meaning 256
    directory.writeUInt8(size % 256, entry + 1); // height
    directory.writeUInt16LE(1, entry + 4); // colour planes
    directory.writeUInt16LE(32, entry + 6); // bits per pixel
    directory.writeUInt32LE(png.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([directory, ...images.map(({ png }) => png)]);
}

/** Every icon the page offers, all drawn from the app's main one. */
function writeIcons(outDir: string): void {
  const svg = readFileSync(join(root, ICON_SOURCE), "utf8");
  const png = (size: number, background?: string) =>
    new Resvg(svg, { fitTo: { mode: "width", value: size }, background }).render().asPng();

  writeFileSync(join(outDir, "favicon.svg"), svg);
  writeFileSync(join(outDir, "favicon.ico"), ico(ICO_SIZES.map((size) => ({ size, png: png(size) }))));
  for (const size of PNG_SIZES) writeFileSync(join(outDir, `icon-${size}.png`), png(size));
  // iOS rounds the corners itself and paints transparent ones black, so its icon is filled to the edges.
  const tile = /<rect [^>]*fill="(#[0-9a-f]{6})"/i.exec(svg)?.[1];
  if (!tile) throw new Error(`${ICON_SOURCE} has no background tile to fill the Apple icon's corners with`);
  writeFileSync(join(outDir, "apple-touch-icon.png"), png(APPLE_ICON_SIZE, tile));
}

export function buildSite(outDir: string): void {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const template = readFileSync(join(root, "site/index.html"), "utf8");
  writeFileSync(join(outDir, "index.html"), fillTemplate(template, siteValues()));
  writeIcons(outDir);
  for (const [name, source] of Object.entries(COPIES)) copyFileSync(join(root, source), join(outDir, name));
}

if (import.meta.main) buildSite(join(root, "site/dist"));
