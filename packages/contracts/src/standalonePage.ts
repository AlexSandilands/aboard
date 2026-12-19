// The pages served outside the web app (the server's sign-in pages, the desktop app's own pages) have no stylesheet of
// the app's, so they take its default theme's colours from here, in light and dark. A test in the web app checks them
// against that theme (`theme/defaultThemePaint.json`).

/** The default theme's colours these pages use, by name: light, then dark. */
export const STANDALONE_PAGE_COLORS = {
  canvas: ["oklch(0.985 0 0)", "oklch(0.155 0.004 255)"],
  surface: ["oklch(1 0 0)", "oklch(0.195 0.005 255)"],
  text: ["oklch(0.24 0.005 255)", "oklch(0.95 0.003 255)"],
  "text-muted": ["oklch(0.52 0.008 255)", "oklch(0.68 0.008 255)"],
  border: ["oklch(0.915 0.003 255)", "oklch(0.28 0.006 255)"],
  input: ["oklch(0.865 0.004 255)", "oklch(0.32 0.007 255)"],
  muted: ["oklch(0.945104 0.007054 256.345)", "oklch(0.214098 0.007054 256.345)"],
  focus: ["oklch(0.5 0.13 255)", "oklch(0.72 0.12 240)"],
  accent: ["oklch(0.5 0.13 255)", "oklch(0.72 0.12 240)"],
  // Filled buttons and tags: the accent pair is white on light blue in dark, too faint to read.
  "message-action": ["oklch(0.42 0.11 255)", "oklch(0.7 0.12 240)"],
  "message-action-foreground": ["oklch(1 0 0)", "oklch(0.18 0.03 255)"],
} as const satisfies Record<string, readonly [string, string]>;

/** The `:root` rule that sets them as `--canvas`, `--text` and so on, following the page's light or dark scheme. */
export const STANDALONE_PAGE_TOKENS_CSS = `:root{color-scheme:light dark;${Object.entries(STANDALONE_PAGE_COLORS)
  .map(([name, [light, dark]]) => `--${name}:light-dark(${light},${dark})`)
  .join(";")}}`;
