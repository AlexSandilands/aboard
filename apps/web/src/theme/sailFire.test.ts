import { describe, expect, it } from "vitest";
import { applyThemePalette, applyThemePreview } from "./applyTheme";
import { FIREFLY_THEME } from "./aboardPalettes";
import { parseThemeColor } from "./color";
import {
  BUILT_IN_THEMES,
  getThemeColorsForAppearance,
  T3_CODE_DARK_THEME_COLORS,
  T3_CODE_LIGHT_THEME_COLORS,
  type ThemeAppearance,
  type ThemeColors,
} from "./palettes";
import { fireDistance, sailFire } from "./sailFire";

const ORANGE = "oklch(0.705 0.213 47.604)";
const GOLD = "oklch(0.87 0.18 92)";
const DEEP_GOLD = "oklch(0.78 0.165 78)";
const RED = "oklch(0.63 0.24 27)";

const oklch = (value: string) => parseThemeColor(value)!.color;

describe("sailFire", () => {
  const themes = [
    ["t3-code", "light", T3_CODE_LIGHT_THEME_COLORS],
    ["t3-code", "dark", T3_CODE_DARK_THEME_COLORS],
    ...BUILT_IN_THEMES.flatMap((theme) =>
      (["light", "dark"] as const).map((mode) => [theme.id, mode, getThemeColorsForAppearance(theme, mode)!] as const),
    ),
  ] as ReadonlyArray<readonly [string, ThemeAppearance, ThemeColors]>;

  it.each(themes)("stands out from the ship and the card in %s, %s", (id, mode, colors) => {
    const fire = sailFire(colors)!;
    const clashes = id === "firefly" || id === "ember";
    expect(fire).toBe(clashes ? (mode === "dark" ? GOLD : DEEP_GOLD) : ORANGE);
    expect(fireDistance(oklch(fire), oklch(colors.messageAction))).toBeGreaterThan(0.127);
    expect(fireDistance(oklch(fire), oklch(colors.surface))).toBeGreaterThan(0.127);
  });

  it("works out a custom theme's fire from its colours", () => {
    const dark = "#141414";
    expect(sailFire({ messageAction: "#ff6900", surface: dark })).toBe(GOLD);
    expect(sailFire({ messageAction: "#ff6900", surface: "#ffffff" })).toBe(DEEP_GOLD);
    expect(sailFire({ messageAction: "#dc2626", surface: dark })).toBe(GOLD);
    // Amber is too close to both orange and gold.
    expect(sailFire({ messageAction: "oklch(0.77 0.17 70)", surface: dark })).toBe(RED);
    // Yellow gold is as far from orange as Grove's.
    expect(sailFire({ messageAction: "oklch(0.87 0.18 92)", surface: dark })).toBe(ORANGE);
    // An orange card, whatever the ship.
    expect(sailFire({ messageAction: "#1b4ed8", surface: "#ff6900" })).not.toBe(ORANGE);
  });

  it("is null while a colour is still being typed", () => {
    expect(sailFire({ messageAction: "#ff", surface: "#141414" })).toBeNull();
    expect(sailFire({ messageAction: "#ff6900", surface: "" })).toBeNull();
  });
});

describe("applying a theme", () => {
  it("sets the fire for the theme and a draft over it, keeps it while typing, and clears it for T3 Code", () => {
    const props = new Map<string, string>();
    const root = {
      dataset: {},
      classList: { toggle: () => true },
      style: {
        setProperty: (name: string, value: string) => props.set(name, value),
        removeProperty: (name: string) => props.delete(name),
      },
    } as unknown as HTMLElement;
    const colors = getThemeColorsForAppearance(FIREFLY_THEME, "dark")!;
    applyThemePalette(root, { theme: FIREFLY_THEME, appearance: "dark", colors });
    expect(props.get("--sail-fire")).toBe(GOLD);

    applyThemePreview(root, { ...colors, messageAction: "#1b4ed8" }, "dark");
    expect(props.get("--sail-fire")).toBe(ORANGE);
    applyThemePreview(root, { ...colors, messageAction: "#1b4ezz" }, "dark");
    expect(props.get("--sail-fire")).toBe(ORANGE);

    applyThemePalette(root, null);
    expect(props.has("--sail-fire")).toBe(false);
  });
});
