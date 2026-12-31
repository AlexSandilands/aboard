import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROJECT_ICON_COLORS } from "~/components/project/projectIconColors";
import { PICKED_CARD } from "~/components/board/PickBox";
import { QUIET_CONTROL } from "~/components/shared/OneRow";
import { toggleVariants } from "~/components/ui/toggle";
import { cn } from "~/lib/utils";
import { DEFAULT_BACKGROUND } from "./applyTheme";
import { BUILT_IN_THEMES, getStandardThemeColors } from "./builtInThemes";
import {
  mixThemeRgbColors,
  parseThemeColor,
  parseThemeRgbColor,
  THEME_BLACK_FOREGROUND,
  themeColorToHex,
  themeContrastRatio,
  type ThemeRgbColor,
} from "./color";
import { createVividThemeColors } from "./derive";
import { remakeManagedLight, sharedLightStatusColors } from "./lightRules";
import { getThemeColorsForAppearance, type ThemeColorRole, type ThemeColors, type ThemeDefinition } from "./palettes";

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

  it("would fail as T3 Code ships it", () => {
    const white = { ...getStandardThemeColors("light"), canvas: "#fcfcfc", surface: "#ffffff", textMuted: "#9f9fa9" };
    expect(shortfalls(white).length).toBeGreaterThan(5);
  });

  it.each(LIGHT_THEMES)("%s can show the colours no theme sets", (_name, colors) => {
    const grounds = [...SURFACES.map((role) => rgb(colors[role])), laneOf(colors), ...pickedSurfaces(colors)];
    const worst = (value: string) => Math.min(...grounds.map((ground) => themeContrastRatio(rgb(value), ground)));
    for (const { text, mark } of Object.values(sharedLightStatusColors())) {
      expect(worst(text)).toBeGreaterThanOrEqual(4.5);
      expect(worst(mark)).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("a theme made of two colours", () => {
  const managed: ThemeDefinition = {
    id: "honey",
    label: "Honey",
    appearance: "light",
    managed: true,
    colors: { ...getStandardThemeColors("light"), canvas: "#fffdf5", accent: "#a16207", surface: "#ffffff" },
    variants: { dark: getStandardThemeColors("dark") },
  };

  it("is made again by the rules when it was saved before them, its dark side as it was", () => {
    const remade = remakeManagedLight(managed);
    expect(shortfalls(remade.colors)).toEqual([]);
    expect(themeColorToHex(remade.colors.accent)).toBe("#a16207");
    expect(remade.variants?.dark).toBe(managed.variants?.dark);
  });

  it("stays put when made again", () => {
    const once = remakeManagedLight(managed).colors;
    const twice = remakeManagedLight({ ...managed, colors: once }).colors;
    const moved = (Object.keys(once) as ThemeColorRole[]).filter((role) => {
      const [a, b] = [rgb(once[role]), rgb(twice[role])];
      return Math.max(Math.abs(a.r - b.r), Math.abs(a.g - b.g), Math.abs(a.b - b.b)) > 1;
    });
    expect(moved).toEqual([]);
  });

  // The editor derives from the page it last made, so picks come one at a time on top of each other.
  it.each([
    ["#ffffff", "#16a34a"],
    ["#fdf6e3", "#16a34a"],
    ["#ffffff", "#808080"],
    ["#dbeafe", "#dc2626"],
    ["#fff5f5", "#db2777"],
  ])("looks the same whichever of %s and %s was picked first", (page, accent) => {
    const start = getStandardThemeColors("light");
    const pageFirst = createVividThemeColors(
      "light",
      createVividThemeColors("light", page, start.accent).canvas,
      accent,
    );
    const accentFirst = createVividThemeColors(
      "light",
      page,
      createVividThemeColors("light", start.canvas, accent).accent,
    );
    expect(themeColorToHex(pageFirst.sidebar)).toBe(themeColorToHex(accentFirst.sidebar));
    expect(themeColorToHex(pageFirst.canvas)).toBe(themeColorToHex(accentFirst.canvas));
  });

  it("takes the accent's hue when only an accent is picked", () => {
    const { canvas, sidebar } = createVividThemeColors("light", getStandardThemeColors("light").canvas, "#16a34a");
    const accent = parseThemeColor("#16a34a")!.color.h;
    for (const surface of [canvas, sidebar]) expect(parseThemeColor(surface)!.color.h).toBeCloseTo(accent, 0);
  });

  it("is left alone when its colours were set one by one, or its page is dark", () => {
    const { managed: _managed, ...byHand } = managed;
    expect(remakeManagedLight(byHand)).toBe(byHand);
    const night = { ...managed, colors: { ...managed.colors, canvas: "#111827" } };
    expect(remakeManagedLight(night).colors).toBe(night.colors);
  });
});

/** The declarations of the first rule that starts with `selector`, without its dark part. */
function lightTokens(selector: string): Map<string, string> {
  const body = css.slice(css.indexOf(selector) + selector.length).split(/@variant dark|\n\}/)[0]!;
  return new Map([...body.matchAll(/^\s+(--[\w-]+): ([^;]+);/gm)].map((m) => [m[1]!, m[2]!]));
}

describe("index.css", () => {
  const root = lightTokens(":root {\n  color-scheme: light;");
  const resolve = (value: string): string => {
    const name = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
    return name === "--color-white" ? "#ffffff" : name ? resolve(root.get(name)!) : value;
  };
  // The block that maps a theme onto the tokens says which role each token is.
  const roleOf = (variable: string) =>
    variable
      .replace("--app-theme-", "")
      .replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase()) as ThemeColorRole;

  it.each([
    [":root {\n  color-scheme: light;", 'html[data-theme-id]:not([data-theme-id=""]) {'],
    ["\n[data-app-sidebar] {", "html[data-theme-id] [data-app-sidebar] {"],
  ])("holds the T3 Code theme by the rules in %j", (tokens, mapping) => {
    const own = lightTokens(tokens);
    const standard = getStandardThemeColors("light");
    let checked = 0;
    for (const [token, value] of lightTokens(mapping)) {
      const variable = /^var\((--app-theme-[\w-]+)\)$/.exec(value)?.[1];
      if (!variable || !own.has(token)) continue;
      const [a, b] = [resolve(own.get(token)!), standard[roleOf(variable)]].map((color) => themeColorToHex(color));
      expect([token, a]).toEqual([token, b]);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(15);
  });

  it("holds the status colours no theme sets", () => {
    const { success, info, important } = sharedLightStatusColors();
    expect([root.get("--success"), root.get("--success-foreground")]).toEqual([success.mark, success.text]);
    expect([root.get("--info"), root.get("--info-foreground")]).toEqual([info.mark, info.text]);
    expect(root.get("--important-foreground")).toBe(important.text);
  });

  it("agrees with the background painted before it loads", () => {
    const page = themeColorToHex(getStandardThemeColors("light").canvas);
    expect(DEFAULT_BACKGROUND.light).toBe(page);
    expect(readFileSync(join(SRC, "../index.html"), "utf8")).toContain(`(dark ? "#0a0a0a" : "${page}")`);
    expect(readFileSync(join(SRC, "../../desktop/src/titleBar.ts"), "utf8")).toContain(`light: "${page}"`);
  });
});

describe("the components", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map((file) => [file, readFileSync(join(SRC, file), "utf8")] as const);

  // A fixed opacity takes quiet text under 4.5:1 in light and lets the page through a card: the faint-* utilities
  // (index.css) keep the whole colour there.
  it("fade quiet text and cards with the faint-* utilities only", () => {
    const faded = /(?<![\w-])(?:text-(?:sidebar-)?muted-foreground|text-secondary-label|bg-card)\/\d+/g;
    const found = files.flatMap(([file, text]) => [...text.matchAll(faded)].map((m) => `${file}: ${m[0]}`));
    expect(found).toEqual([]);
  });

  // Status text fades the same way, so a faded one needs its whole colour set for light in the same class list.
  it("fade status text in dark only", () => {
    const faded = /(?<!dark:\S*)text-(?:error|warning|success|info|destructive|important)(?:-foreground)?\/\d+([^"]*)/g;
    const found = files.flatMap(([file, text]) =>
      [...text.matchAll(faded)].filter((m) => !/ light:\S*text-/.test(m[1]!)).map((m) => `${file}: ${m[0]}`),
    );
    expect(found).toEqual([]);
  });

  // A whole element faded takes its text with it: the dim-* utilities (index.css) fade it in dark only.
  it("set a whole element back with the dim-* utilities only", () => {
    const faded =
      /(?:archivedAt|inactive|heldBack|blocked|dimmed) (?:&&|\?) "[^"]*(?<![\w:-])opacity-\d+|tabular-nums opacity-\d+/g;
    // Icons without a word in them.
    const icons = ["SplitCard.tsx", "SidebarRailContent.tsx", "TaskSectionNav.tsx"];
    const found = files
      .filter(([file]) => !icons.some((icon) => file.endsWith(icon)))
      .flatMap(([file, text]) => [...text.matchAll(faded)].map((m) => `${file}: ${m[0]}`));
    expect(found).toEqual([]);
  });

  // The empty part of a progress bar (42% in light) is a track, and the count beside the bar says the same.
  it("draw grey marks with bg-mark-faint-* only", () => {
    const faded = /(?<![\w:-])bg-muted-foreground\/\d+(?![\d]| light:(?:bg-muted-foreground\/42|border ))/g;
    const drawings = ["PanelAnimationsPreview.tsx", "skeleton.tsx"];
    const found = files
      .filter(([file]) => !drawings.some((drawing) => file.endsWith(drawing)))
      .flatMap(([file, text]) => [...text.matchAll(faded)].map((m) => `${file}: ${m[0]}`));
    expect(found).toEqual([]);
  });

  // `light:` outranks a plain class whatever the order, so whoever replaces a light: colour needs one too.
  it("replace a light colour with a light one", () => {
    const pressed = toggleVariants({ variant: "segmented" });
    expect(cn(pressed).match(/(?<!\S)light:data-pressed:bg-\S+/g)).toEqual(["light:data-pressed:bg-card"]);
    expect(pressed).toContain("light:data-pressed:border-icon-muted");
    const select = cn("bg-background light:bg-card", QUIET_CONTROL);
    expect(select.match(/(?<!\S)light:bg-\S+/g)).toEqual(["light:bg-transparent"]);
    const card = cn("bg-card-faint-40 light:bg-card hover:bg-accent/40", PICKED_CARD);
    expect(card.match(/(?<!\S)light:(?:hover:)?bg-\S+/g)).toHaveLength(2);
  });

  it("draw project icons that show on every surface", () => {
    const palette = readFileSync(join(SRC, "../node_modules/tailwindcss/theme.css"), "utf8");
    const darkest = rgb(getStandardThemeColors("light").sidebar);
    const faint = PROJECT_ICON_COLORS.flatMap(({ value, className }) => {
      const name = /^text-([\w-]+)/.exec(className)![1]!;
      const color = new RegExp(`--color-${name}: ([^;]+);`).exec(palette)![1]!;
      const ratio = themeContrastRatio(rgb(color), darkest);
      return ratio < 3 ? [`${value}: ${ratio.toFixed(2)}`] : [];
    });
    expect(faint).toEqual([]);
  });
});
