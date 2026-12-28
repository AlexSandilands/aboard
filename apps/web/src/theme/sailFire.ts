import { parseThemeColor, type ThemeOklch } from "./color";
import type { ThemeColors } from "./palettes";

/** The fire of the lit Sail icon (`SailLitIcon`). Not a colour role: those are T3 Code's theme format. */
export const SAIL_FIRE_VARIABLE = "--sail-fire";

/** Tailwind's orange-500, also the default in index.css. */
const ORANGE: ThemeOklch = { L: 0.705, C: 0.213, h: 47.604 };
const GOLD: ThemeOklch = { L: 0.87, C: 0.18, h: 92 };
/** The bright gold is too pale on a light card. */
const DEEP_GOLD: ThemeOklch = { L: 0.78, C: 0.165, h: 78 };
/** For a ship that is itself gold or amber. */
const RED: ThemeOklch = { L: 0.63, C: 0.24, h: 27 };

/** Lightness counts for less: a dark red ship and orange fire still read as one colour at the icon's 14 px. */
const LIGHTNESS_WEIGHT = 0.4;
/** Set by eye: Ember's red (0.118) and orange still blend, Grove's gold (0.136) and orange don't. */
const MIN_DISTANCE = 0.127;

/** How far apart two colours look on the icon: their distance in OKLab, with lightness weighed down. */
export function fireDistance(a: ThemeOklch, b: ThemeOklch): number {
  const lab = ({ L, C, h }: ThemeOklch) => {
    const hue = (h * Math.PI) / 180;
    return [L * LIGHTNESS_WEIGHT, C * Math.cos(hue), C * Math.sin(hue)] as const;
  };
  const [l1, a1, b1] = lab(a);
  const [l2, a2, b2] = lab(b);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
}

/**
 * Orange, unless the ship (the theme's accent) or the card is too close to it: then the next fire colour that stands out
 * from both, or the one that comes nearest to that. Null while either colour is still being typed in the theme editor.
 */
export function sailFire({ messageAction, surface }: Pick<ThemeColors, "messageAction" | "surface">): string | null {
  const ship = parseThemeColor(messageAction)?.color;
  const card = parseThemeColor(surface)?.color;
  if (!ship || !card) return null;
  const apart = (fire: ThemeOklch) => Math.min(fireDistance(fire, ship), fireDistance(fire, card));
  const fires = [ORANGE, card.L > 0.6 ? DEEP_GOLD : GOLD, RED];
  const fire =
    fires.find((candidate) => apart(candidate) >= MIN_DISTANCE) ??
    fires.reduce((best, candidate) => (apart(candidate) > apart(best) ? candidate : best));
  return `oklch(${fire.L} ${fire.C} ${fire.h})`;
}
