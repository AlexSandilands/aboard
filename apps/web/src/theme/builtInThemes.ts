// The themes the board offers, as it shows them: T3 Code's palettes are copied as they are (palettes.ts), and their light
// sides brought into line with the board's rules here (lightRules.ts). Their dark sides are untouched.
import { BRIDGE_THEME, FIREFLY_THEME, TIDE_THEME } from "./aboardPalettes";
import { decodeThemeColors } from "./color";
import { applyLightRules, withLightRules } from "./lightRules";
import {
  EMBER_THEME,
  GROVE_THEME,
  IRIS_THEME,
  OCEAN_THEME,
  T3_CODE_DARK_THEME_COLORS,
  T3_CODE_LIGHT_THEME_COLORS,
  type ThemeAppearance,
  type ThemeColors,
  type ThemeDefinition,
} from "./palettes";

/** The board's own themes, shown first. */
export const BOARD_THEMES: ReadonlyArray<ThemeDefinition> = [BRIDGE_THEME, FIREFLY_THEME, TIDE_THEME];
/** T3 Code's themes, shown after the T3 Code card. */
export const T3_THEMES: ReadonlyArray<ThemeDefinition> = [GROVE_THEME, OCEAN_THEME, EMBER_THEME, IRIS_THEME].map(
  withLightRules,
);
export const BUILT_IN_THEMES: ReadonlyArray<ThemeDefinition> = [...BOARD_THEMES, ...T3_THEMES];

const STANDARD_THEME_COLORS: Readonly<Record<ThemeAppearance, ThemeColors>> = {
  light: applyLightRules(T3_CODE_LIGHT_THEME_COLORS),
  dark: decodeThemeColors(T3_CODE_DARK_THEME_COLORS),
};

/** The T3 Code theme's palette in canonical form, the same colours as index.css's tokens: where the editor starts from. */
export function getStandardThemeColors(appearance: ThemeAppearance): ThemeColors {
  return STANDARD_THEME_COLORS[appearance];
}
