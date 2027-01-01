import {
  AppRequest,
  DesktopLeaveAsk,
  themeModesOf,
  type AppLook,
  type AppRequestArgs,
  type AppTheme,
  type DesktopAppearanceAnswer,
} from "@repo/contracts";
import type { QueryClient } from "@tanstack/react-query";
import {
  CARD_PARTS,
  isLocked,
  isOff,
  putBack,
  takeOff,
  type CardLayout,
  type CardPart,
} from "~/components/board/cardLayout.logic";
import { holdsDrafts, type Field } from "~/lib/drafts";
import {
  clampSetting,
  CONTRAST,
  DEFAULT_APPEARANCE_PREFS,
  GLASS_OPACITY,
  INTERFACE_FONT_SIZE,
  PANEL_ANIMATION_MS,
  type AppearancePrefs,
} from "~/theme/appearance.logic";
import { BOARD_THEMES, T3_THEMES } from "~/theme/builtInThemes";
import { getThemeModes, T3_CODE_THEME_ID, type ThemeAppearance, type ThemeDefinition } from "~/theme/palettes";
import { findTheme, selectWholeTheme, themeOwners, type ThemeSelection } from "~/theme/themeState.logic";

// The command line's changes to how the desktop app looks (docs/features/desktop.md#commands-from-a-terminal): checked as
// Settings checks them, with a sentence for what it wouldn't let you pick.

type Listed = AppTheme["themes"][number];
export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };
const no = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** Every theme in the order Settings shows them. T3 Code has no definition: it is the board's own colours. */
export function listedThemes(custom: readonly ThemeDefinition[]): Listed[] {
  const listed = (own: boolean) => (theme: ThemeDefinition) => ({
    id: theme.id,
    name: theme.label,
    sides: [...getThemeModes(theme)],
    own,
  });
  return [
    ...BOARD_THEMES.map(listed(false)),
    { id: T3_CODE_THEME_ID, name: "T3 Code", sides: ["light", "dark"], own: false },
    ...T3_THEMES.map(listed(false)),
    ...custom.map(listed(true)),
  ];
}

export function themeState(
  selection: ThemeSelection,
  shown: ThemeAppearance,
  custom: readonly ThemeDefinition[],
): AppTheme {
  const owners = themeOwners(selection, custom);
  const named = (id: string | null) => ({
    id: id ?? T3_CODE_THEME_ID,
    name: findTheme(id, custom)?.label ?? "T3 Code",
  });
  return {
    mode: selection.mode,
    shown,
    light: named(owners.light),
    dark: named(owners.dark),
    themes: listedThemes(custom),
  };
}

function themeNamed(themes: readonly Listed[], named: string): Checked<Listed> {
  const exact = themes.find(({ id }) => id === named);
  if (exact) return { ok: true, value: exact };
  const word = named.toLowerCase();
  const same = themes.filter(({ id, name }) => id.toLowerCase() === word || name.toLowerCase() === word);
  if (same.length === 1) return { ok: true, value: same[0]! };
  if (same.length > 1) {
    return no(`${same.length} themes are called ${named}. Use an id: ${same.map(({ id }) => id).join(", ")}.`);
  }
  return no(`There is no theme called ${named}. There are: ${shortList(themes.map(({ name }) => name))}.`);
}

/** What was picked, or why it can't be. */
export function pickTheme(
  args: AppRequestArgs<"app theme">,
  selection: ThemeSelection,
  custom: readonly ThemeDefinition[],
): Checked<ThemeSelection> {
  const modes = themeModesOf(args);
  if (modes.length > 1) return no(`It can't be ${modes.join(" and ")} at once.`);
  const mode = modes[0] ?? selection.mode;
  if (args.name === undefined) return { ok: true, value: { ...selection, mode } };
  const found = themeNamed(listedThemes(custom), args.name);
  if (!found.ok) return found;
  const theme = found.value;
  if (modes[0] && modes[0] !== "system" && !theme.sides.includes(modes[0])) {
    return no(`${theme.name} has no ${modes[0]} colours.`);
  }
  const id = theme.id === T3_CODE_THEME_ID ? null : theme.id;
  return { ok: true, value: { ...selectWholeTheme(selection, id, custom), mode } };
}

type LookArgs = AppRequestArgs<"app look">;
type Range = { min: number; max: number; step?: number; default: number };
type Amount = "contrast" | "glass" | "animations" | "fontSize";
type Switched = "smoothMotion" | "zoom";
type Font = "font" | "monoFont";

const AMOUNTS: Record<Amount, { name: string; pref: keyof AppearancePrefs; range: Range; unit: string }> = {
  contrast: { name: "Contrast", pref: "contrast", range: CONTRAST, unit: "%" },
  glass: { name: "Glass opacity", pref: "glassOpacity", range: GLASS_OPACITY, unit: "%" },
  animations: { name: "Panel animations", pref: "panelAnimationMs", range: PANEL_ANIMATION_MS, unit: " ms" },
  fontSize: { name: "Interface size", pref: "fontSize", range: INTERFACE_FONT_SIZE, unit: " px" },
};
const FONTS: Record<Font, { name: string; pref: "fontSans" | "fontMono" }> = {
  font: { name: "Interface font", pref: "fontSans" },
  monoFont: { name: "Monospace font", pref: "fontMono" },
};
/** What puts the standard font back, as an empty field does in Settings. */
const DEFAULT_FONT = "default";

const takes = ({ range: { min, max, step }, unit }: (typeof AMOUNTS)[Amount]): string =>
  `${min} to ${max}${unit}${step ? `, in steps of ${step}` : ""}`;

export interface Look {
  prefs: AppearancePrefs;
  card: CardLayout;
}

export function lookState({ prefs, card }: Look): AppLook {
  const amount = (key: Amount): AppLook["settings"][number] => ({
    key,
    name: AMOUNTS[key].name,
    value: prefs[AMOUNTS[key].pref],
    standard: AMOUNTS[key].range.default,
    takes: takes(AMOUNTS[key]),
  });
  const switched = (key: Switched, name: string, on: (p: AppearancePrefs) => boolean) => ({
    key,
    name,
    value: on(prefs),
    standard: on(DEFAULT_APPEARANCE_PREFS),
    takes: "on or off",
  });
  const font = (key: Font, kind: string) => ({
    key,
    name: FONTS[key].name,
    value: prefs[FONTS[key].pref] || DEFAULT_FONT,
    standard: DEFAULT_FONT,
    takes: `${kind} on this computer, or ${DEFAULT_FONT}`,
  });
  return {
    settings: [
      amount("contrast"),
      amount("glass"),
      amount("animations"),
      switched("smoothMotion", "Smooth board motion", (p) => p.boardMotion === "snapshot"),
      switched("zoom", "Zoom the task window from its card", (p) => p.windowZoom),
      font("font", "a font"),
      amount("fontSize"),
      font("monoFont", "a monospace font"),
    ],
    card: PARTS.map((id) => ({ id, name: CARD_PARTS[id].name, on: !isOff(card, id), always: isLocked(id) })),
  };
}

const PARTS = Object.keys(CARD_PARTS) as CardPart[];

function partNamed(named: string): Checked<CardPart> {
  const word = named.toLowerCase();
  const part = PARTS.find((id) => id.toLowerCase() === word || CARD_PARTS[id].name.toLowerCase() === word);
  if (part) return { ok: true, value: part };
  return no(`A task card has no part called ${named}. It has: ${PARTS.join(", ")}.`);
}

export interface FontChecks {
  available: (font: string) => boolean;
  monospace: (font: string) => boolean;
}

/** The look with the changes in it, or why one can't be. One that can't leaves all of it as it is. */
export function changeLook(args: LookArgs, look: Look, fonts: FontChecks): Checked<Look> {
  const patch: Partial<Record<keyof AppearancePrefs, unknown>> = {};
  for (const key of Object.keys(AMOUNTS) as Amount[]) {
    const value = args[key];
    if (value === undefined) continue;
    const { name, pref, range } = AMOUNTS[key];
    if (value < range.min || value > range.max) return no(`${name} goes from ${takes(AMOUNTS[key])}.`);
    patch[pref] = clampSetting(value, range);
  }
  if (args.smoothMotion) patch.boardMotion = args.smoothMotion === "on" ? "snapshot" : "reflow";
  if (args.zoom) patch.windowZoom = args.zoom === "on";
  for (const key of Object.keys(FONTS) as Font[]) {
    const font = args[key]?.trim();
    if (font === undefined) continue;
    const standard = font.toLowerCase() === DEFAULT_FONT;
    if (!standard && !fonts.available(font)) return no(`This computer has no font called ${font}.`);
    if (!standard && key === "monoFont" && !fonts.monospace(font)) return no(`${font} isn't a monospace font.`);
    patch[FONTS[key].pref] = standard ? "" : font;
  }
  let { card } = look;
  const shown = new Set<CardPart>();
  for (const named of args.cardShow ?? []) {
    const part = partNamed(named);
    if (!part.ok) return part;
    shown.add(part.value);
    card = putBack(card, part.value);
  }
  for (const named of args.cardHide ?? []) {
    const part = partNamed(named);
    if (!part.ok) return part;
    if (isLocked(part.value)) return no(`${CARD_PARTS[part.value].name} is always on the card.`);
    if (shown.has(part.value)) return no(`${CARD_PARTS[part.value].name} can't be both shown and hidden.`);
    card = takeOff(card, part.value);
  }
  return { ok: true, value: { prefs: { ...look.prefs, ...patch } as AppearancePrefs, card } };
}

/** Names for a sentence: someone can have imported hundreds of themes. */
function shortList(names: readonly string[], most = 20): string {
  const left = names.length - most;
  return left > 0 ? `${names.slice(0, most).join(", ")} and ${left} more` : names.join(", ");
}

/** The page itself: its look, saving a change of it as Settings does, and whether it holds something unsaved. */
export interface PageLook {
  theme: () => { selection: ThemeSelection; shown: ThemeAppearance; custom: readonly ThemeDefinition[] };
  saveTheme: (selection: ThemeSelection) => void;
  look: () => Look;
  saveLook: (look: Look) => void;
  fonts: FontChecks;
  /** Whether something here would be lost if another page took its place. */
  unsaved: () => boolean;
  /** Takes no more input, as another page is about to. */
  leave: () => void;
  /** Takes input again: the other page didn't come. */
  stay: () => void;
}

/**
 * Whether leaving the page could lose something: what an editor holds, or a save under way. Some of those wait for the one before
 * them, and any can still be refused.
 */
export const unsavedWork = (queryClient: Pick<QueryClient, "isMutating">, focused: Field | null): boolean =>
  holdsDrafts(focused) || queryClient.isMutating() > 0;

/** Answers one ask of the command line's. A change that is refused saves nothing. */
export function answerAsk(ask: unknown, page: PageLook): DesktopAppearanceAnswer {
  const leaving = DesktopLeaveAsk.safeParse(ask);
  if (leaving.success) {
    if (leaving.data.command === "stay") page.stay();
    const unsaved = page.unsaved();
    if (leaving.data.command === "leave" && !unsaved) page.leave();
    return { ok: true, data: { unsaved } };
  }
  // From an app that can be newer than this page.
  const parsed = AppRequest.safeParse(ask);
  if (!parsed.success || (parsed.data.command !== "app theme" && parsed.data.command !== "app look")) {
    return no("The server is older than the app and doesn't know that yet. Update the server.");
  }
  const changes = Object.keys(parsed.data.args).length > 0;
  if (parsed.data.command === "app theme") {
    if (changes) {
      const { selection, custom } = page.theme();
      const picked = pickTheme(parsed.data.args, selection, custom);
      if (!picked.ok) return picked;
      page.saveTheme(picked.value);
    }
    const { selection, shown, custom } = page.theme();
    return { ok: true, data: themeState(selection, shown, custom) };
  }
  if (changes) {
    const changed = changeLook(parsed.data.args, page.look(), page.fonts);
    if (!changed.ok) return changed;
    page.saveLook(changed.value);
  }
  return { ok: true, data: lookState(page.look()) };
}
