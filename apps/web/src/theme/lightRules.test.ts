import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILT_IN_THEMES, getStandardThemeColors } from "./builtInThemes";
import {
  mixThemeRgbColors,
  parseThemeRgbColor,
  THEME_BLACK_FOREGROUND,
  themeContrastRatio,
  type ThemeRgbColor,
} from "./color";
import { createVividThemeColors } from "./derive";
import { sharedLightStatusColors } from "./lightRules";
import { getThemeColorsForAppearance, type ThemeColorRole, type ThemeColors } from "./palettes";

const SRC = join(import.meta.dirname, "..");
const css = readFileSync(join(SRC, "index.css"), "utf8");

const rgb = (value: string) => parseThemeRgbColor(value, THEME_BLACK_FOREGROUND);
/** `--lane` in index.css. */
const laneOf = (colors: ThemeColors) => mixThemeRgbColors(rgb(colors.canvas), rgb(colors.sidebar), 0.77);

// Every light theme the board offers, and what people can make: pale, dark, garish and colourless picks.
const LIGHT_THEMES: ReadonlyArray<readonly [string, ThemeColors]> = [
  ["t3-code", getStandardThemeColors("light")],
  ...BUILT_IN_THEMES.map((theme) => [theme.id, getThemeColorsForAppearance(theme, "light")!] as const),
  ...(
    [
      ["#ffffff", "#ffe100"],
      ["#ffffff", "#808080"],
      ["#fdf6e3", "#268bd2"],
      ["#c8c8c8", "#111111"],
      ["#ffd0d0", "#ff0000"],
      ["#eafff0", "#00ff80"],
    ] as const
  ).map(([page, accent]) => [`${page} with ${accent}`, createVividThemeColors("light", page, accent)] as const),
];

const SURFACES: ReadonlyArray<ThemeColorRole> = [
  "canvas",
  "surface",
  "surfaceRaised",
  "surfaceOverlay",
  "muted",
  "sidebar",
];

/** What each colour must reach on every surface: 4.5:1 for text, 3:1 for icons, focus and status marks. */
const ON_EVERY_SURFACE: ReadonlyArray<[ThemeColorRole, number]> = [
  ["text", 7],
  ["textMuted", 4.5],
  ["mutedForeground", 4.5],
  ["placeholder", 4.5],
  ["secondaryLabel", 4.5],
  ["sidebarMutedForeground", 4.5],
  ["errorForeground", 4.5],
  ["warningForeground", 4.5],
  ["iconMuted", 3],
  ["error", 3],
  ["warning", 3],
  ["focus", 3],
];

const PAIRS: ReadonlyArray<[ThemeColorRole, ThemeColorRole, number]> = [
  ["accentSurfaceForeground", "accentSurface", 4.5],
  ["text", "accentSurface", 7],
  ["mutedForeground", "accentSurface", 4.5],
  ["mutedForeground", "sidebarRowHover", 4.5],
  ["errorForeground", "errorSurface", 4.5],
  ["warningForeground", "warningSurface", 4.5],
  ["updateForeground", "updateSurface", 4.5],
  ["messageActionForeground", "messageAction", 4.5],
  ["messageAction", "surface", 4.5],
  ["codeForeground", "codeBackground", 7],
  ["input", "surface", 3],
  ["input", "canvas", 3],
  ["searchMatchForeground", "searchMatchBackground", 4.5],
  ["searchMatchActiveForeground", "searchMatchActiveBackground", 4.5],
];

/** Surfaces next to each other, and how far apart they have to be to be told apart. */
const APART: ReadonlyArray<[string, (colors: ThemeColors) => [ThemeRgbColor, ThemeRgbColor], number]> = [
  ["card on column", (c) => [rgb(c.surface), laneOf(c)], 1.18],
  ["card on page", (c) => [rgb(c.surface), rgb(c.canvas)], 1.09],
  ["column on page", (c) => [laneOf(c), rgb(c.canvas)], 1.08],
  ["sidebar and page", (c) => [rgb(c.sidebar), rgb(c.canvas)], 1.1],
  ["selected row on sidebar", (c) => [rgb(c.sidebarRowSelected), rgb(c.sidebar)], 1.2],
  // Most lines are drawn at 60% of the border colour.
  ["faded line on card", (c) => [mixThemeRgbColors(rgb(c.surface), rgb(c.border), 0.6), rgb(c.surface)], 1.4],
];

/** What a picked card or row is painted with (PickBox.tsx): at rest, over the open task, and under the pointer. */
const pickedSurfaces = (c: ThemeColors) =>
  [0.75, 0.45, 1].map((share) => mixThemeRgbColors(rgb(c.surface), rgb(c.accentSurface), share));

const ON_PICKED: ReadonlyArray<ThemeColorRole> = [
  "text",
  "mutedForeground",
  "secondaryLabel",
  "errorForeground",
  "warningForeground",
  "updateForeground",
];

/** The least a grey mark keeps of the quiet text's colour, `--mark-floor` in index.css. */
const MARK_FLOOR = Number(/--mark-floor: (\d+)%/.exec(css)![1]) / 100;

/** The pairs that fall short, so a failure names them all. */
function shortfalls(colors: ThemeColors): string[] {
  const low: string[] = [];
  const check = (name: string, a: ThemeRgbColor, b: ThemeRgbColor, minimum: number) => {
    const ratio = themeContrastRatio(a, b);
    if (ratio < minimum) low.push(`${name}: ${ratio.toFixed(2)}, needs ${minimum}`);
  };
  for (const [role, minimum] of ON_EVERY_SURFACE) {
    for (const surface of SURFACES) check(`${role} on ${surface}`, rgb(colors[role]), rgb(colors[surface]), minimum);
    check(`${role} on column`, rgb(colors[role]), laneOf(colors), minimum);
  }
  for (const [a, b, minimum] of PAIRS) check(`${a} on ${b}`, rgb(colors[a]), rgb(colors[b]), minimum);
  const picked = pickedSurfaces(colors);
  for (const role of ON_PICKED) {
    for (const surface of picked) check(`${role} on a picked card`, rgb(colors[role]), surface, 4.5);
  }
  for (const surface of [...SURFACES.map((role) => rgb(colors[role])), laneOf(colors), ...picked]) {
    check("grey mark", mixThemeRgbColors(surface, rgb(colors.mutedForeground), MARK_FLOOR), surface, 3);
    // The ring and the icon of an agent or Sail at work, on their tile's tint (.working-tile in index.css).
    for (const mark of [rgb(colors.messageAction), rgb(sharedLightStatusColors().info.text)])
      check("working mark", mark, mixThemeRgbColors(surface, mark, 0.12), 3);
  }
  // The edge of a pressed segment (toggle.tsx), against the track around it and its fill: the card, or On's and Preview's
  // tint (ModeSwitch.tsx).
  const fills = [rgb(colors.warning), rgb(sharedLightStatusColors().info.mark)].map((mark) =>
    mixThemeRgbColors(rgb(colors.surface), mark, 0.16),
  );
  for (const ground of [rgb(colors.sidebar), rgb(colors.surface), ...fills]) {
    check("edge of a pressed segment", rgb(colors.iconMuted), ground, 3);
  }
  // Filled buttons under the pointer (button.tsx, badge.tsx).
  for (const role of ["messageAction", "error"] as const) {
    const hovered = mixThemeRgbColors(rgb(colors[role]), rgb("#000"), 0.12);
    check(`white on a hovered ${role}`, rgb("#fff"), hovered, 4.5);
  }
  check("white on error", rgb("#fff"), rgb(colors.error), 4.5);
  check("black on warning", rgb("#000"), rgb(colors.warning), 4.5);
  for (const [name, of, minimum] of APART) check(name, ...of(colors), minimum);
  return low;
}

describe("every light theme", () => {
  it.each(LIGHT_THEMES)("%s reads well and tells its surfaces apart", (_name, colors) => {
    expect(shortfalls(colors)).toEqual([]);
  });
});
