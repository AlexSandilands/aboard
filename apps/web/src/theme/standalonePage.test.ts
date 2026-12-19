import { STANDALONE_PAGE_COLORS } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { parseThemeRgbColor, themeContrastRatio, THEME_BLACK_FOREGROUND } from "./color";
import defaultThemePaint from "./defaultThemePaint.json";

// U13: the sign-in and first-run pages drew in colours of their own. They take the default theme's.
describe("the standalone pages' colours", () => {
  it("are the default theme's, in light and dark", () => {
    for (const [name, [light, dark]] of Object.entries(STANDALONE_PAGE_COLORS)) {
      const key = `--app-theme-${name}` as keyof typeof defaultThemePaint.light.vars;
      expect([name, light, dark]).toEqual([name, defaultThemePaint.light.vars[key], defaultThemePaint.dark.vars[key]]);
    }
  });

  // code-web-astra R6: white on the dark theme's light blue accent was 2.37:1. Filled buttons and tags take the
  // message action pair, which the theme keeps readable.
  it("keep filled buttons and tags readable, in light and dark", () => {
    const pair = STANDALONE_PAGE_COLORS["message-action"].map((background, i) => [
      background,
      STANDALONE_PAGE_COLORS["message-action-foreground"][i]!,
    ]);
    for (const [background, foreground] of pair) {
      const ratio = themeContrastRatio(
        parseThemeRgbColor(background!, THEME_BLACK_FOREGROUND),
        parseThemeRgbColor(foreground!, THEME_BLACK_FOREGROUND),
      );
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    }
  });
});
