// The pages served outside the web app (the server's sign-in pages, the desktop app's own pages) have no stylesheet of
// the app's, so they take its default theme's colours from here, in light and dark. A test in the web app checks them
// against that theme (`theme/defaultThemePaint.json`).

/** The default theme's colours these pages use, by name: light, then dark. */
export const STANDALONE_PAGE_COLORS = {
  canvas: ["oklch(0.955 0.009 255)", "oklch(0.155 0.004 255)"],
  surface: ["oklch(0.992 0.003 255)", "oklch(0.195 0.005 255)"],
  text: ["oklch(0.24 0.035 255)", "oklch(0.95 0.003 255)"],
  "text-muted": ["oklch(0.479392 0.03 255)", "oklch(0.68 0.008 255)"],
  border: ["oklch(0.75 0.032 255)", "oklch(0.28 0.006 255)"],
  input: ["oklch(0.611616 0.02 255)", "oklch(0.32 0.007 255)"],
  muted: ["oklch(0.942 0.011 255)", "oklch(0.214098 0.007054 256.345)"],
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

export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * The app's mark: the web favicon (`apps/web/public/favicons/a-card.svg`, which the desktop build also rasterises for the
 * window and tray), inline as these pages may load nothing. `pnpm check` keeps it the same as the file.
 */
export const LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#16161b"/><path d="M8.5 25.5L16 6.5L23.5 25.5" fill="none" stroke="#a5b4fc" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/><rect x="10" y="16.5" width="12" height="4.6" rx="1.6" fill="#6366f1"/></svg>';

/** The mark and the product's name, at the top of a page's card. */
export const brandLine = (name: string): string =>
  `<div class="brand"><span aria-hidden="true">${LOGO_SVG}</span><span>${escapeHtml(name)}</span></div>`;
