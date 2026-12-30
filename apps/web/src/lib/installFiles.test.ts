import {
  APPLE_ICON_PATH,
  BRAND,
  INSTALL_FILES,
  MANIFEST_ICONS,
  MANIFEST_PATH,
  SERVICE_WORKER_PATH,
} from "@repo/contracts";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { installFiles } from "../../installFiles";

const publicFile = (path: string) => fileURLToPath(new URL(`../../public${path}`, import.meta.url));
const files = installFiles();

/** A PNG's width and height, from its header. */
const sizeOf = (png: string | Buffer) => {
  const bytes = Buffer.from(png);
  expect(bytes.subarray(1, 4).toString()).toBe("PNG");
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
};

describe("what makes the web app installable", () => {
  it("has a manifest that opens every board of the server in a window of its own", () => {
    const manifest = JSON.parse(String(files.get(MANIFEST_PATH)?.body)) as Record<string, unknown>;
    expect(manifest).toMatchObject({ name: BRAND.name, id: "/", start_url: "/", scope: "/", display: "standalone" });
    for (const key of ["background_color", "theme_color"]) expect(manifest[key]).toMatch(/^#[0-9a-f]{6}$/);
    expect(manifest.icons).toEqual(
      MANIFEST_ICONS.map(({ path, size, purpose }) => ({
        src: path,
        sizes: `${size}x${size}`,
        type: "image/png",
        purpose,
      })),
    );
  });

  it("draws every icon at the size it is named with", () => {
    for (const { path, size } of MANIFEST_ICONS) expect(sizeOf(files.get(path)!.body)).toEqual([size, size]);
    expect(sizeOf(files.get(APPLE_ICON_PATH)!.body)).toEqual([180, 180]);
  });

  it("has a file for each path the server opens without a sign-in", () => {
    for (const path of INSTALL_FILES)
      expect([path, files.has(path) || existsSync(publicFile(path))]).toEqual([path, true]);
  });
});

describe("the service worker", () => {
  it("leaves every request to the network and keeps nothing, so no phone stays on an old version", () => {
    const listeners = new Map<string, () => void>();
    let skipped = false;
    // No `caches` and no `fetch` in here: a worker that reached for either would throw.
    runInNewContext(readFileSync(publicFile(SERVICE_WORKER_PATH), "utf8"), {
      self: {
        addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
        skipWaiting: () => (skipped = true),
      },
    });
    expect(listeners.has("fetch")).toBe(false);
    for (const listener of listeners.values()) listener();
    expect(skipped).toBe(true);
  });
});
