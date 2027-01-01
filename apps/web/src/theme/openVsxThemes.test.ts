import { sha256 } from "@noble/hashes/sha2.js";
import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";

import { importOpenVsxThemeExtension, type OpenVsxThemeExtension } from "./openVsxThemes";
import { themeColorToHex } from "./color";
import { getThemeColorsForAppearance } from "./palettes";

function urlOf(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

const ASSET_ROOT = "https://open-vsx.org/api/demo/theme/1.0.0/file";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const EXTENSION: OpenVsxThemeExtension = {
  collectionId: "open-vsx:demo.theme",
  id: "demo.theme",
  name: "Demo Theme",
  publisher: "demo",
  description: "",
  downloadCount: 1,
  iconUrl: null,
  sourceUrl: null,
  license: "MIT",
  manifestUrl: `${ASSET_ROOT}/package.json`,
  sha256Url: `${ASSET_ROOT}/demo.theme-1.0.0.sha256`,
  version: "1.0.0",
  vsixUrl: `${ASSET_ROOT}/demo.theme-1.0.0.vsix`,
};

const THEMES = [
  { label: "Demo Dark", uiTheme: "vs-dark", path: "./themes/demo-dark.json" },
  { label: "Demo Light", uiTheme: "vs", path: "./themes/demo-light.json" },
];

/** Open VSX with one package, whose own manifest says `packaged`; `checksum` in place of its own. */
async function serve(packaged: { license?: string }, checksum?: string) {
  const zip = new JSZip();
  const manifest = { publisher: "demo", name: "theme", version: "1.0.0", contributes: { themes: THEMES } };
  zip.file("extension/package.json", JSON.stringify({ ...manifest, ...packaged }));
  zip.file(
    "extension/themes/base.jsonc",
    `{
      // inherited workbench colors
      "colors": { "editor.foreground": "#eeeeee", "focusBorder": "#8b5cf6", },
    }`,
  );
  zip.file(
    "extension/themes/demo-dark.json",
    `{ "include": "./base.jsonc", "colors": { "editor.background": "#111111" } }`,
  );
  zip.file(
    "extension/themes/demo-light.json",
    `{ "colors": { "editor.background": "#fafafa", "editor.foreground": "#222222", "focusBorder": "#8b5cf6" } }`,
  );
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  const own = [...sha256(new Uint8Array(bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const url = urlOf(input);
      if (url === EXTENSION.manifestUrl) return new Response(JSON.stringify(manifest));
      if (url === EXTENSION.sha256Url) return new Response(`${checksum ?? own}  demo.vsix`);
      return new Response(bytes);
    }),
  );
}

describe("Open VSX themes", () => {
  it("imports a package's light and dark files as one theme, with the colours one of them includes", async () => {
    await serve({ license: "MIT" });
    const [theme, ...others] = await importOpenVsxThemeExtension(EXTENSION);
    expect(others).toEqual([]);
    expect(theme).toMatchObject({ label: "Demo", collection: { id: "open-vsx:demo.theme" } });
    expect(getThemeColorsForAppearance(theme!, "light")).not.toBeNull();
    const dark = getThemeColorsForAppearance(theme!, "dark")!;
    expect([dark.canvas, dark.text].map(themeColorToHex)).toEqual(["#111111", "#eeeeee"]);
  });

  it("refuses a package that isn't the one advertised: another licence, none, or another checksum", async () => {
    await serve({ license: "Proprietary" });
    await expect(importOpenVsxThemeExtension(EXTENSION)).rejects.toThrow("does not match its advertised license");
    await serve({});
    await expect(importOpenVsxThemeExtension(EXTENSION)).rejects.toThrow("does not match its advertised license");
    await serve({ license: "MIT" }, "0".repeat(64));
    await expect(importOpenVsxThemeExtension(EXTENSION)).rejects.toThrow("integrity check");
  });
});
