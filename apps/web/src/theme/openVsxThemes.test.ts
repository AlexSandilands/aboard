import { sha256 } from "@noble/hashes/sha2.js";
import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";

import { importOpenVsxThemeExtension, type OpenVsxThemeExtension } from "./openVsxThemes";
import { parseThemeColor, themeColorToHex } from "./color";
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

describe("Open VSX themes", () => {
  it("downloads a verified VSIX, reads JSONC includes, and pairs contributed variants", async () => {
    const zip = new JSZip();
    zip.file("extension/.gitkeep", "");
    for (let index = 0; index < 3_000; index += 1) {
      zip.file(`extension/node_modules/package-${index}.js`, "");
    }
    zip.file(
      "extension/themes/base.jsonc",
      `{
        // inherited workbench colors
        "colors": {
          "editor.foreground": "#eeeeee",
          "focusBorder": "#8b5cf6",
          "editor.findMatchBackground": "#663399",
          "editor.findMatchForeground": "#ffffff",
          "editor.findMatchHighlightBackground": "#445566",
          "editor.findMatchHighlightForeground": "#ffffff",
        },
      }`,
    );
    zip.file(
      "extension/themes/demo-dark.json",
      `{
        "include": "./base.jsonc",
        "colors": {
          "editor.background": "#111111",
          "editor.findMatchHighlightBackground": "#ffffff20"
        }
      }`,
    );
    zip.file(
      "extension/themes/demo-light.json",
      `{
        "colors": {
          "editor.background": "#fafafa",
          "editor.foreground": "#222222",
          "focusBorder": "#8b5cf6",
          "editor.findMatchBackground": "#335577",
          "editor.findMatchForeground": "#ffffff",
          "editor.findMatchHighlightBackground": "#bbddff",
          "editor.findMatchHighlightForeground": "#112233"
        }
      }`,
    );
    zip.file(
      "extension/themes/demo.json",
      `{
        "colors": {
          "editor.background": "#181818",
          "editor.foreground": "#eeeeee"
        }
      }`,
    );
    const packagedManifest = {
      publisher: "demo",
      name: "theme",
      version: "1.0.0",
      license: "MIT",
      contributes: {
        themes: [
          { label: "Demo Dark", uiTheme: "vs-dark", path: "./themes/demo-dark.json" },
          { label: "Demo Light", uiTheme: "vs", path: "./themes/demo-light.json" },
          { label: "Demo", uiTheme: "vs-dark", path: "./themes/demo.json" },
        ],
      },
    };
    let packageBytes = new ArrayBuffer(0);
    let checksum = "";
    const rebuildPackage = async () => {
      zip.file("extension/package.json", JSON.stringify(packagedManifest));
      packageBytes = await zip.generateAsync({
        type: "arraybuffer",
        comment: `PK\u0005\u0006${"x".repeat(26)}`,
      });
      checksum = [...sha256(new Uint8Array(packageBytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    };
    await rebuildPackage();
    const manifest = {
      contributes: { themes: [{ label: "Wrong", path: "./themes/missing.json" }] },
    };
    const extension: OpenVsxThemeExtension = {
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
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input: string | URL | Request) => {
        const url = urlOf(input);
        if (url === extension.manifestUrl) {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        if (url === extension.sha256Url) return new Response(`${checksum}  demo.vsix`);
        return new Response(packageBytes, {
          status: 200,
          headers: { "Content-Length": String(packageBytes.byteLength) },
        });
      }),
    );

    const themes = await importOpenVsxThemeExtension(extension);

    expect(themes).toHaveLength(2);
    expect(new Set(themes.map((theme) => theme.id)).size).toBe(2);
    expect(themes.every((theme) => /^ovx-[a-z0-9-]+-[0-9a-f]{12}$/.test(theme.id))).toBe(true);
    expect(themes.every((theme) => theme.collection?.id === "open-vsx:demo.theme")).toBe(true);
    const paired = themes.find(
      (theme) =>
        getThemeColorsForAppearance(theme, "light") !== null && getThemeColorsForAppearance(theme, "dark") !== null,
    )!;
    expect(paired.label).toBe("Demo");
    // Neutral, so the page takes the accent's hue at the lightness every light theme has (lightRules.ts).
    expect(parseThemeColor(paired.colors.canvas)!.color.L).toBeCloseTo(0.955, 3);
    expect(themeColorToHex(getThemeColorsForAppearance(paired, "dark")!.canvas)).toBe("#111111");
    expect(themeColorToHex(getThemeColorsForAppearance(paired, "dark")!.text)).toBe("#eeeeee");
    const darkColors = getThemeColorsForAppearance(paired, "dark")!;
    expect(themeColorToHex(darkColors.searchMatchActiveBackground)).toBe("#663399");
    expect(themeColorToHex(darkColors.searchMatchActiveForeground)).toBe("#ffffff");
    expect(themeColorToHex(darkColors.searchMatchBackground)).toBe("#2f2f2f");
    expect(themeColorToHex(darkColors.searchMatchForeground)).toBe("#ffffff");
    expect(themeColorToHex(paired.colors.searchMatchActiveBackground)).toBe("#335577");
    expect(themeColorToHex(paired.colors.searchMatchActiveForeground)).toBe("#ffffff");
    expect(themeColorToHex(paired.colors.searchMatchBackground)).toBe("#bbddff");
    expect(themeColorToHex(paired.colors.searchMatchForeground)).toBe("#112233");

    packagedManifest.contributes.themes[0]!.label = "Renamed Dark";
    packagedManifest.contributes.themes[1]!.label = "Renamed Light";
    packagedManifest.contributes.themes[2]!.label = "Renamed Solo";
    await rebuildPackage();
    const renamedThemes = await importOpenVsxThemeExtension(extension);
    expect(renamedThemes.map((theme) => theme.id)).toEqual(themes.map((theme) => theme.id));

    packagedManifest.contributes.themes.push({
      label: "Duplicate Demo",
      uiTheme: "vs-dark",
      path: "./themes/demo.json",
    });
    await rebuildPackage();
    const duplicatePathThemes = await importOpenVsxThemeExtension(extension);
    expect(new Set(duplicatePathThemes.map((theme) => theme.id)).size).toBe(duplicatePathThemes.length);
    expect(themes.every(({ id }) => duplicatePathThemes.some((theme) => theme.id === id))).toBe(true);
    packagedManifest.contributes.themes.pop();

    packagedManifest.contributes.themes[2]!.path = "./themes/missing.json";
    await rebuildPackage();
    await expect(importOpenVsxThemeExtension(extension)).rejects.toThrow("could not be imported safely");
    packagedManifest.contributes.themes[2]!.path = "./themes/demo.json";

    packagedManifest.license = "Proprietary";
    await rebuildPackage();
    await expect(importOpenVsxThemeExtension(extension)).rejects.toThrow("does not match its advertised license");

    Reflect.deleteProperty(packagedManifest, "license");
    await rebuildPackage();
    await expect(importOpenVsxThemeExtension(extension)).rejects.toThrow("does not match its advertised license");
  });

  it("rejects a package whose Open VSX checksum does not match", async () => {
    const extension: OpenVsxThemeExtension = {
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
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input: string | URL | Request) => {
        const url = urlOf(input);
        if (url === extension.manifestUrl) {
          return new Response(JSON.stringify({ contributes: { themes: [{ path: "./theme.json" }] } }));
        }
        if (url === extension.sha256Url) return new Response("0".repeat(64));
        return new Response(new Uint8Array([1, 2, 3]));
      }),
    );

    await expect(importOpenVsxThemeExtension(extension)).rejects.toThrow("integrity check");
  });
});
