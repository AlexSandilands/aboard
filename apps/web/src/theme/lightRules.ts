// The rules every light theme follows (docs/reference/style.md#light-themes): the lightness of each surface is fixed, so
// cards, columns, the page and the sidebar always tell apart, and a theme brings only its hue, accent and action
// colour. Text, icons and control edges are solved to a contrast on the darkest surface they can sit on.
import {
  DARK_LUMINANCE,
  mixThemeRgbColors,
  parseThemeColor,
  readableThemeForeground,
  solveOklchLightness,
  THEME_WHITE_FOREGROUND,
  themeOklchToRgb,
  themeOklchToThemeColor,
  themeRelativeLuminance,
  themeRgbToThemeColor,
  type ThemeOklch,
  type ThemeRgbColor,
} from "./color";
import type { ThemeAppearance, ThemeColors, ThemeDefinition } from "./palettes";

/** What makes one light theme different from the next. */
interface LightThemeSeed {
  /** The OKLCH hue the surfaces and text are tinted with. */
  hue: number;
  /** Selection and focus. */
  accent: ThemeOklch;
  /** Filled buttons and links; the accent when left out. */
  action?: ThemeOklch;
  /** The page, where a user picked it; kept inside PAGE_RANGE. */
  page?: ThemeOklch;
}

/** Lightness and chroma of each surface: the card is the lightest, then the page, the columns and the sidebar. */
const SURFACES = {
  page: { L: 0.955, C: 0.009 },
  sidebar: { L: 0.912, C: 0.02 },
  /** The board's columns: `--lane` in index.css mixes it from the sidebar and the page. */
  lane: { L: 0.922, C: 0.017 },
  card: { L: 0.992, C: 0.003 },
  raised: { L: 0.935, C: 0.013 },
  muted: { L: 0.942, C: 0.011 },
} as const;

/** The contrast each kind of mark reaches on every surface it can sit on. */
const CONTRAST = {
  quietText: 5,
  icon: 4.5,
  controlEdge: 3.1,
  focus: 3.2,
  action: 5,
  selectedText: 6,
  /** Words in the action colour, on a selected or picked row. */
  actionText: 4.6,
  statusText: 4.8,
  statusMark: 3.1,
  filledText: 4.5,
} as const;

/** How far a picked page may go: any whiter and a card no longer stands out from it. */
const PAGE_RANGE = { minL: 0.93, maxL: 0.955, maxC: 0.03 } as const;

/** Below this a colour has no hue of its own worth following. */
const MIN_CHROMA = 0.0015;

/** Below this an accent is a grey, and a theme with nothing else to follow takes the T3 Code theme's cool hue. */
const MIN_ACCENT_CHROMA = 0.02;
const NEUTRAL_HUE = 264;

/**
 * A page needs more tint than this to count as a picked colour. The rules give every page a little, and the editor
 * derives from its own last page, so that tint must not hold back the accent's hue.
 */
const PICKED_PAGE_CHROMA = SURFACES.page.C + 0.002;

/** Hue and chroma of the status colours, the same in every light theme. */
const STATUS = {
  error: [27, 0.2],
  warning: [55, 0.13],
  success: [158, 0.12],
  info: [258, 0.18],
  important: [295, 0.2],
} as const;

const css = themeOklchToThemeColor;

/** The lightest shade that reaches the contrast on `ground`, and a hair over, for the rounding to 8-bit channels. */
function solveOn(ground: ThemeRgbColor, C: number, h: number, ratio: number): ThemeOklch {
  return darkenTo({ L: 0.95, C, h }, ground, ratio);
}

/** The colour as it is where it already reaches the contrast, else just dark enough. */
function darkenTo(color: ThemeOklch, ground: ThemeRgbColor, ratio: number): ThemeOklch {
  return solveOklchLightness(color, ground, ratio + 0.02, "darker");
}

function darkest(colors: ReadonlyArray<ThemeOklch>): ThemeRgbColor {
  return colors.map(themeOklchToRgb).reduce(darkerOf);
}

function darkerOf(a: ThemeRgbColor, b: ThemeRgbColor): ThemeRgbColor {
  return themeRelativeLuminance(b) < themeRelativeLuminance(a) ? b : a;
}

function surfacesOf(hue: number, picked?: ThemeOklch): Record<keyof typeof SURFACES, ThemeOklch> {
  const { minL, maxL, maxC } = PAGE_RANGE;
  const pageL = picked ? Math.min(maxL, Math.max(minL, picked.L)) : SURFACES.page.L;
  // A page with more colour than usual (a cream one, say) carries it to the others, and a darker one takes them down
  // with it, so they stay as far apart. The card stays: it is what stands out.
  const extraC = picked ? Math.max(0, Math.min(maxC, picked.C) - SURFACES.page.C) : 0;
  const drop = SURFACES.page.L - pageL;
  const at = ({ L, C }: { L: number; C: number }): ThemeOklch => ({ L: L - drop, C: C + extraC, h: hue });
  return {
    page: at(SURFACES.page),
    sidebar: at(SURFACES.sidebar),
    lane: at(SURFACES.lane),
    card: { L: SURFACES.card.L, C: SURFACES.card.C + extraC * 0.3, h: hue },
    raised: at(SURFACES.raised),
    muted: at(SURFACES.muted),
  };
}

/** A status colour's text, readable on every surface and on its own tint; its mark (dots, icons); and that tint. */
function statusColors(grounds: ReadonlyArray<ThemeOklch>, [hue, chroma]: readonly [number, number]) {
  const surface = { L: 0.93, C: 0.045, h: hue };
  return {
    text: css(solveOn(darkest([...grounds, surface]), chroma, hue, CONTRAST.statusText)),
    mark: css(solveOn(darkest(grounds), chroma + 0.03, hue, CONTRAST.statusMark)),
    surface: css(surface),
  };
}

/** The whole light palette from a hue and the theme's two colours. */
export function lightThemeColors({ hue: h, accent, action = accent, page: picked }: LightThemeSeed): ThemeColors {
  const surfaces = surfacesOf(h, picked);
  const { page, sidebar, card, raised, muted } = surfaces;
  const grounds = Object.values(surfaces);
  const ground = darkest(grounds);

  const text = css({ L: 0.24, C: 0.035, h });
  const quiet = css(solveOn(ground, 0.03, h, CONTRAST.quietText));
  // Lines are mostly drawn at 50 to 70% of the border colour; over a card that comes out near `softLine`.
  const line = css({ L: 0.75, C: 0.032, h });
  const softLine = css({ L: 0.845, C: 0.024, h });

  const filled = darkenTo(action, themeOklchToRgb(card), CONTRAST.action);
  const selected: ThemeOklch = { L: 0.915, C: Math.min(0.045, accent.C), h: accent.h };
  const selectedRgb = themeOklchToRgb(selected);
  // A picked row under the pointer: PICKED_ROW and PICKED_CARD (PickBox.tsx) at their strongest, on the page.
  const pickedRgb = mixThemeRgbColors(themeOklchToRgb(page), themeOklchToRgb(filled), 0.19);

  // Its mark also fills badges and buttons with white text.
  const errorFill = css(solveOn(THEME_WHITE_FOREGROUND, 0.23, STATUS.error[0], CONTRAST.filledText));
  const error = { ...statusColors(grounds, STATUS.error), mark: errorFill };
  const warning = statusColors(grounds, STATUS.warning);

  return {
    canvas: css(page),
    chrome: css(page),
    toolbar: css(page),
    toolbarForeground: text,
    toolbarBorder: softLine,
    toolbarControl: css(card),
    toolbarControlForeground: text,
    toolbarControlHover: css(raised),
    surface: css(card),
    surfaceRaised: css(raised),
    surfaceOverlay: css(card),
    text,
    textMuted: quiet,
    border: line,
    input: css(solveOn(darkest([page, card, raised, muted]), 0.02, h, CONTRAST.controlEdge)),
    focus: css(darkenTo(accent, ground, CONTRAST.focus)),
    accent: css(accent),
    accentForeground: themeRgbToThemeColor(readableThemeForeground(themeOklchToRgb(accent))),
    secondary: css(muted),
    secondaryForeground: text,
    muted: css(muted),
    mutedForeground: quiet,
    placeholder: quiet,
    secondaryLabel: quiet,
    iconMuted: css(solveOn(ground, 0.02, h, CONTRAST.icon)),
    error: error.mark,
    errorForeground: error.text,
    errorSurface: error.surface,
    warning: warning.mark,
    warningForeground: warning.text,
    warningSurface: warning.surface,
    update: css(filled),
    updateForeground: css(darkenTo(action, darkerOf(selectedRgb, pickedRgb), CONTRAST.actionText)),
    updateSurface: css(selected),
    accentSurface: css(selected),
    accentSurfaceForeground: css(solveOn(selectedRgb, Math.min(0.09, accent.C), accent.h, CONTRAST.selectedText)),
    messageSurface: css(selected),
    messageForeground: text,
    messageAction: css(filled),
    messageActionForeground: themeRgbToThemeColor(THEME_WHITE_FOREGROUND),
    messageActionHover: css({ ...filled, L: filled.L - 0.05 }),
    codeBackground: css(raised),
    codeForeground: text,
    searchMatchBackground: css({ L: 0.9, C: 0.1, h: 90 }),
    searchMatchForeground: text,
    searchMatchActiveBackground: css({ L: 0.78, C: 0.15, h: 70 }),
    searchMatchActiveForeground: text,
    sidebar: css(sidebar),
    sidebarForeground: text,
    sidebarMutedForeground: quiet,
    sidebarControlSurface: css({ ...sidebar, L: sidebar.L - 0.03 }),
    sidebarRowHover: css({ ...sidebar, L: sidebar.L + 0.03 }),
    sidebarRowActive: css(card),
    sidebarRowSelected: css(card),
    sidebarBorder: softLine,
    terminalBackground: css(page),
    terminalForeground: text,
    terminalCursor: css(filled),
    terminalSelection: css(selected),
    terminalScrollbar: softLine,
    terminalScrollbarHover: line,
  };
}

/**
 * The status colours no theme sets, which index.css holds for all of them: solved on the darkest surface a light theme
 * can have, whatever its hue.
 */
export function sharedLightStatusColors() {
  const grounds = Array.from({ length: 24 }, (_, i) => {
    const h = i * 15;
    return Object.values(surfacesOf(h, { L: PAGE_RANGE.minL, C: PAGE_RANGE.maxC, h }));
  }).flat();
  return {
    success: statusColors(grounds, STATUS.success),
    info: statusColors(grounds, STATUS.info),
    important: statusColors(grounds, STATUS.important),
  };
}

const oklchOf = (value: string) => parseThemeColor(value)?.color ?? null;

/** Whether the rules apply to a picked background: a light theme can be given a dark one. */
export function isLightPage(appearance: ThemeAppearance, page: ThemeRgbColor): boolean {
  return appearance === "light" && themeRelativeLuminance(page) >= DARK_LUMINANCE;
}

/** The palette for a background, accent and action colour an imported theme brings, the background moved into range. */
export function lightThemeColorsFrom(page: ThemeOklch, accent: ThemeOklch, action = accent): ThemeColors {
  return lightThemeColors({ hue: page.C > MIN_CHROMA ? page.h : accent.h, accent, action, page });
}

/**
 * The palette of a theme made of two colours (`managed`). It depends only on what was picked, not the order: a page
 * clearly tinted gives the hue, else the accent does.
 */
export function managedLightColors(page: ThemeOklch, accent: ThemeOklch): ThemeColors {
  if (page.C > PICKED_PAGE_CHROMA) return lightThemeColors({ hue: page.h, accent, page });
  // Without its trace of tint, which the page made from it would carry on, and could then pass for a picked one.
  const hue = accent.C >= MIN_ACCENT_CHROMA ? accent.h : NEUTRAL_HUE;
  return lightThemeColors({ hue, accent, page: { ...page, C: 0 } });
}

/** A palette made without the rules, brought into line: it keeps its hue, its accent and its action colour. */
export function applyLightRules(colors: ThemeColors): ThemeColors {
  const accent = oklchOf(colors.accent)!;
  const sidebar = oklchOf(colors.sidebar)!;
  return lightThemeColors({
    hue: sidebar.C > MIN_CHROMA ? sidebar.h : accent.h,
    accent,
    action: oklchOf(colors.messageAction)!,
  });
}

/** The theme with `change` made to its light colours, if it has any; its dark side stays as it is. */
function mapLightColors(theme: ThemeDefinition, change: (colors: ThemeColors) => ThemeColors): ThemeDefinition {
  if (theme.appearance === "light") return { ...theme, colors: change(theme.colors) };
  const light = theme.variants?.light;
  return light ? { ...theme, variants: { ...theme.variants, light: change(light) } } : theme;
}

export function withLightRules(theme: ThemeDefinition): ThemeDefinition {
  return mapLightColors(theme, applyLightRules);
}

/**
 * The light side of a theme made from a background and an accent (`managed`), made again by today's rules, so one saved
 * before them looks like the rest. Colours set one by one aren't managed and are never touched.
 */
export function remakeManagedLight(theme: ThemeDefinition): ThemeDefinition {
  if (!theme.managed) return theme;
  return mapLightColors(theme, (colors) => {
    const page = oklchOf(colors.canvas);
    const accent = oklchOf(colors.accent);
    return page && accent && isLightPage("light", themeOklchToRgb(page)) ? managedLightColors(page, accent) : colors;
  });
}
