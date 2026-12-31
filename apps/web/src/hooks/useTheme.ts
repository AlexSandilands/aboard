// Adapted from T3 Code (apps/web/src/hooks/useTheme.ts), MIT — see NOTICE.
// The appearance mode, the base theme, the light/dark halves and custom themes, all kept in this browser. The
// index.html boot script reads the mode and the paint snapshot written here.
import { storageKey } from "@repo/contracts";
import { useSyncExternalStore } from "react";
import { desktopBridge } from "~/lib/desktopBridge";
import { applyThemePalette, applyThemePreview, DEFAULT_BACKGROUND, toHexColor } from "~/theme/applyTheme";
import type { ThemeAppearance, ThemeColors, ThemeDefinition } from "~/theme/palettes";
import { parseStoredThemes } from "~/theme/themeFile";
import {
  installTheme,
  parseThemeLibrary,
  reidReservedThemes,
  removeThemes,
  replaceCollection,
  themesInCollection,
  type ThemeLibrary,
  updateTheme,
} from "~/theme/themeLibrary.logic";
import {
  buildPaintSnapshot,
  DEFAULT_THEME_ID,
  DEFAULT_THEME_MODE,
  isThemeMode,
  migrateThemeSelection,
  parseThemeHalves,
  parseThemeId,
  remapThemeSelection,
  resolveActiveTheme,
  resolveDesktopTheme,
  resolveThemeAppearance,
  selectThemeHalf,
  selectWholeTheme,
  serializeThemeId,
  type ThemeHalves,
  type ThemeMode,
  type ThemeSelection,
} from "~/theme/themeState.logic";

/** The appearance mode. Kept under the name callers already use. */
export type Theme = ThemeMode;

const MODE_KEY = storageKey("theme");
const THEME_ID_KEY = storageKey("theme-id");
const HALVES_KEY = storageKey("theme-halves");
const CUSTOM_THEMES_KEY = storageKey("themes");
/** Read by the boot script in index.html; see buildPaintSnapshot. */
export const THEME_PAINT_KEY = storageKey("theme-paint");
const KEYS = new Set([MODE_KEY, THEME_ID_KEY, HALVES_KEY, CUSTOM_THEMES_KEY]);
const MEDIA_QUERY = "(prefers-color-scheme: dark)";

let listeners: Array<() => void> = [];

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable; the choice still applies for this session.
  }
}

let customCache: { raw: string | null; themes: ThemeDefinition[] } = { raw: null, themes: [] };

function readCustomThemes(): ThemeDefinition[] {
  const raw = read(CUSTOM_THEMES_KEY);
  if (raw !== customCache.raw) customCache = { raw, themes: parseStoredThemes(raw) };
  return customCache.themes;
}

function readSelection(custom: ReadonlyArray<ThemeDefinition>): ThemeSelection {
  const mode = read(MODE_KEY);
  return {
    mode: isThemeMode(mode) ? mode : DEFAULT_THEME_MODE,
    themeId: parseThemeId(read(THEME_ID_KEY), custom),
    halves: parseThemeHalves(read(HALVES_KEY), custom),
  };
}

function writeSelection(selection: ThemeSelection) {
  write(MODE_KEY, selection.mode);
  write(THEME_ID_KEY, serializeThemeId(selection.themeId));
  const { light, dark } = selection.halves;
  write(HALVES_KEY, light || dark ? JSON.stringify(selection.halves) : null);
}

function systemDark(): boolean {
  return window.matchMedia(MEDIA_QUERY).matches;
}

export interface ThemeSnapshot {
  /** The appearance mode: light, dark or system. */
  theme: Theme;
  resolvedTheme: ThemeAppearance;
  themeId: string | null;
  themeHalves: ThemeHalves;
  customThemes: ReadonlyArray<ThemeDefinition>;
}

const SERVER_SNAPSHOT: ThemeSnapshot = {
  theme: DEFAULT_THEME_MODE,
  resolvedTheme: "dark",
  themeId: DEFAULT_THEME_ID,
  themeHalves: {},
  customThemes: [],
};
let lastSnapshot: ThemeSnapshot = SERVER_SNAPSHOT;

/** The theme as it is now, for code outside React too. */
export function themeSnapshot(): ThemeSnapshot {
  const customThemes = readCustomThemes();
  const selection = readSelection(customThemes);
  const next: ThemeSnapshot = {
    theme: selection.mode,
    resolvedTheme: resolveThemeAppearance(selection, systemDark(), customThemes),
    themeId: selection.themeId,
    themeHalves: selection.halves,
    customThemes,
  };
  const prev = lastSnapshot;
  if (
    prev.theme === next.theme &&
    prev.resolvedTheme === next.resolvedTheme &&
    prev.themeId === next.themeId &&
    prev.themeHalves.light === next.themeHalves.light &&
    prev.themeHalves.dark === next.themeHalves.dark &&
    prev.customThemes === next.customThemes
  ) {
    return prev;
  }
  lastSnapshot = next;
  return next;
}

/** Tells the desktop shell which appearance its native controls should use and what colour to paint behind the page. */
function reportToDesktop(selection: ThemeSelection, custom: ReadonlyArray<ThemeDefinition>, background: string) {
  const bridge = desktopBridge();
  if (!bridge) return;
  bridge.setTheme(resolveDesktopTheme(selection, custom));
  const hex = toHexColor(background);
  // An older shell's preload has no setBackgroundColor.
  if (hex) bridge.setBackgroundColor?.(hex);
}

/** The theme editor's draft while it is open: painted over the saved theme until the editor closes. */
let preview: { colors: ThemeColors; appearance: ThemeAppearance } | null = null;

function applyCurrent(suppressTransitions: boolean) {
  const custom = readCustomThemes();
  const selection = readSelection(custom);
  const appearance = resolveThemeAppearance(selection, systemDark(), custom);
  const active = resolveActiveTheme(selection, appearance, custom);
  const root = document.documentElement;
  if (suppressTransitions) root.classList.add("no-transitions");
  const dark = appearance === "dark";
  root.classList.toggle("dark", dark);
  root.style.colorScheme = dark ? "dark" : "light";
  applyThemePalette(root, active);
  const background = active?.colors.canvas ?? DEFAULT_BACKGROUND[appearance];
  root.style.backgroundColor = background;
  // What a phone paints its status bar with, which the installed app has right above its own top bar.
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute("content", background);
  // A tab or OS change mid-edit re-applies the saved theme; the draft stays on top of it.
  if (preview) applyThemePreview(root, preview.colors, preview.appearance);
  write(THEME_PAINT_KEY, JSON.stringify(buildPaintSnapshot(selection, custom)));
  reportToDesktop(selection, custom, background);
  if (suppressTransitions) {
    // Force a reflow so no-transitions applies before it is removed.
    root.getBoundingClientRect();
    requestAnimationFrame(() => root.classList.remove("no-transitions"));
  }
}

/**
 * Custom themes saved under an id that has since become reserved (a "Tide" from before the built-in Tide) aren't read,
 * so give them an id of their own and carry the selection along. Writes nothing when no saved id is reserved.
 */
function reidCustomThemes() {
  let library: ThemeLibrary;
  try {
    library = parseThemeLibrary(read(CUSTOM_THEMES_KEY));
  } catch {
    return; // Not a list: leave it for the Appearance page to report.
  }
  const { stored, renamed } = reidReservedThemes(library.stored);
  if (renamed.size === 0) return;
  write(CUSTOM_THEMES_KEY, JSON.stringify(stored));
  const remapped = remapThemeSelection(read(THEME_ID_KEY), read(HALVES_KEY), renamed);
  if (remapped.themeId !== null) write(THEME_ID_KEY, remapped.themeId);
  if (remapped.halves !== null) write(HALVES_KEY, remapped.halves);
}

/**
 * Called once at startup. index.html painted from the snapshot, but the snapshot may be missing (first run) or stale
 * (a theme changed shape in an update), and the shell hasn't heard the theme yet.
 */
export function initTheme() {
  reidCustomThemes();
  // Before applyCurrent writes this load's own paint snapshot, which the migration reads.
  const migrated = migrateThemeSelection(read(THEME_ID_KEY), read(THEME_PAINT_KEY));
  if (migrated !== null) write(THEME_ID_KEY, migrated);
  applyCurrent(false);
  // Registered once here, not per subscriber: each re-apply writes storage and messages the shell, and the theme has
  // to follow the OS and other tabs even when no component using the hook is mounted.
  window.matchMedia(MEDIA_QUERY).addEventListener("change", () => {
    applyCurrent(true);
    emit();
  });
  window.addEventListener("storage", (event) => {
    if (event.key !== null && !KEYS.has(event.key)) return;
    applyCurrent(true);
    emit();
  });
}

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.push(listener);
  return () => {
    listeners = listeners.filter((l) => l !== listener);
  };
}

/** Saves what was picked, and shows it. */
export function pickTheme(
  change: (selection: ThemeSelection, custom: ReadonlyArray<ThemeDefinition>) => ThemeSelection,
) {
  const custom = readCustomThemes();
  writeSelection(change(readSelection(custom), custom));
  applyCurrent(true);
  emit();
}

const setTheme = (mode: Theme) => pickTheme((s) => ({ ...s, mode }));
/** Clicking a card: the theme (null for T3 Code) takes both appearances. */
const setThemeId = (themeId: string | null) => pickTheme((s, custom) => selectWholeTheme(s, themeId, custom));
/** Clicking one orb: the theme takes only that appearance. */
const setThemeHalf = (appearance: ThemeAppearance, themeId: string | null) =>
  pickTheme((s, custom) => selectThemeHalf(s, appearance, themeId, custom));

/** Re-applies the saved theme and tells subscribers, after the custom theme list changed underneath it. */
function refreshTheme() {
  applyCurrent(true);
  emit();
}

/** Paints the theme editor's draft over the board without saving anything. */
export function previewThemeColors(colors: ThemeColors, appearance: ThemeAppearance) {
  preview = { colors, appearance };
  applyThemePreview(document.documentElement, colors, appearance);
}

/** Drops the draft and puts the saved theme back. */
export function endThemePreview() {
  if (!preview) return;
  preview = null;
  refreshTheme();
}

function readLibrary(): ThemeLibrary {
  return parseThemeLibrary(read(CUSTOM_THEMES_KEY));
}

function writeLibrary(library: ThemeLibrary) {
  try {
    window.localStorage.setItem(CUSTOM_THEMES_KEY, JSON.stringify(library.stored));
  } catch {
    throw new Error("Browser storage is unavailable, so the theme was not saved.");
  }
  // Selections naming a removed theme fall back on read; write the cleaned selection so a theme imported later under
  // the same id doesn't come back on its own.
  writeSelection(readSelection(readCustomThemes()));
  refreshTheme();
}

function saved(library: ThemeLibrary, id: string): ThemeDefinition {
  return library.themes.find((theme) => theme.id === id)!;
}

/**
 * The saved custom themes. Every change throws an Error with a message for the user (a taken id, unreadable or full
 * storage), and re-applies the theme once written.
 */
export const customThemeLibrary = {
  themes: (): ReadonlyArray<ThemeDefinition> => readCustomThemes(),
  /** The installed themes of one collection, read fresh: used to detect that it changed during a download. */
  collection: (collectionId: string) => themesInCollection(readLibrary(), collectionId),
  install(theme: ThemeDefinition): ThemeDefinition {
    const next = installTheme(readLibrary(), theme);
    writeLibrary(next);
    return saved(next, theme.id);
  },
  update(theme: ThemeDefinition): ThemeDefinition {
    const next = updateTheme(readLibrary(), theme);
    writeLibrary(next);
    return saved(next, theme.id);
  },
  remove(ids: ReadonlyArray<string>) {
    if (ids.length > 0) writeLibrary(removeThemes(readLibrary(), ids));
  },
  replaceCollection(
    collectionId: string,
    themes: ReadonlyArray<ThemeDefinition>,
    expected?: ReadonlyArray<ThemeDefinition>,
  ): ReadonlyArray<ThemeDefinition> {
    const next = replaceCollection(readLibrary(), collectionId, themes, expected);
    writeLibrary(next);
    return themesInCollection(next, collectionId);
  },
};

export function useTheme() {
  const snapshot = useSyncExternalStore(subscribe, themeSnapshot, () => SERVER_SNAPSHOT);
  return { ...snapshot, setTheme, setThemeId, setThemeHalf } as const;
}
