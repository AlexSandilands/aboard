import { WINDOW_CONTROLS_META } from "@repo/contracts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DEFAULT_BACKGROUND } from "./applyTheme";
import { getStandardThemeColors } from "./builtInThemes";
import { themeColorToHex } from "./color";
import defaultThemePaint from "./defaultThemePaint.json";
import { sharedLightStatusColors } from "./lightRules";
import type { ThemeColorRole } from "./palettes";
import { buildPaintSnapshot, DEFAULT_THEME_ID } from "./themeState.logic";

// Colours that have to be written down twice: what paints before the app has loaded can't ask the theme.

const WEB = join(import.meta.dirname, "../..");
const css = readFileSync(join(WEB, "src/index.css"), "utf8");
const html = readFileSync(join(WEB, "index.html"), "utf8");

/** The declarations of the first rule that starts with `selector`, without its dark part. */
function lightTokens(selector: string): Map<string, string> {
  const body = css.slice(css.indexOf(selector) + selector.length).split(/@variant dark|\n\}/)[0]!;
  return new Map([...body.matchAll(/^\s+(--[\w-]+): ([^;]+);/gm)].map((m) => [m[1]!, m[2]!]));
}
const root = lightTokens(":root {\n  color-scheme: light;");

it("holds the light T3 Code theme in index.css", () => {
  const resolve = (value: string): string => {
    const name = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
    return name === "--color-white" ? "#ffffff" : name ? resolve(root.get(name)!) : value;
  };
  const standard = getStandardThemeColors("light");
  const wrong: string[] = [];
  let checked = 0;
  for (const [tokens, mapping] of [
    [":root {\n  color-scheme: light;", 'html[data-theme-id]:not([data-theme-id=""]) {'],
    ["\n[data-app-sidebar] {", "html[data-theme-id] [data-app-sidebar] {"],
  ] as const) {
    const own = lightTokens(tokens);
    // The block that maps a theme onto the tokens says which role each token is.
    for (const [token, value] of lightTokens(mapping)) {
      const variable = /^var\(--app-theme-([\w-]+)\)$/.exec(value)?.[1];
      if (!variable || !own.has(token)) continue;
      const role = variable.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase()) as ThemeColorRole;
      const [written, themed] = [resolve(own.get(token)!), standard[role]].map((color) => themeColorToHex(color));
      if (written !== themed) wrong.push(`${token}: ${written}, the theme has ${themed}`);
      checked += 1;
    }
  }
  const { success, info, important } = sharedLightStatusColors();
  const status = { success: success.mark, "success-foreground": success.text, info: info.mark };
  for (const [name, color] of Object.entries({
    ...status,
    "info-foreground": info.text,
    "important-foreground": important.text,
  })) {
    if (root.get(`--${name}`) !== color) wrong.push(`--${name}: ${root.get(`--${name}`)}, the theme has ${color}`);
  }
  expect(wrong).toEqual([]);
  expect(checked).toBeGreaterThan(30);
});

it("paints the page's own background before the app has loaded", () => {
  const page = themeColorToHex(getStandardThemeColors("light").canvas);
  expect(DEFAULT_BACKGROUND.light).toBe(page);
  expect(html).toContain(`(dark ? "#0a0a0a" : "${page}")`);
  expect(readFileSync(join(WEB, "../desktop/src/titleBar.ts"), "utf8")).toContain(`light: "${page}"`);
  // When a palette changes, write this as JSON.stringify(snapshot, null, 2) of the snapshot here.
  expect(defaultThemePaint).toEqual(buildPaintSnapshot({ mode: "dark", themeId: DEFAULT_THEME_ID, halves: {} }, []));
  // Read by the desktop app before it shows the page: the page makes room for a Mac's traffic lights.
  expect(html).toContain(`<meta name="${WINDOW_CONTROLS_META}" content="start end" />`);
});
