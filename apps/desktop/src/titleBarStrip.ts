import { WINDOW_CONTROLS_META } from "@repo/contracts";
import type { WebContents } from "electron";

/** The page's own word, in its HTML, that it keeps clear of controls at the window's start. */
const MAKES_ROOM = `document.querySelector('meta[name="${WINDOW_CONTROLS_META}"][content~="start"]') !== null`;

/** The title bar's height, and nothing in full screen, where a Mac's window has no lights. */
const STRIP = "env(titlebar-area-height, 0px)";

/**
 * Moves the web app down, below a strip the window is dragged by. It names what every web app so far has at the top of the
 * window: the shell and the sidebar beside it, that sidebar as a sheet, the update pill and a phone's filter page. Dialogs
 * start below the title bar by themselves.
 */
export const STRIP_CSS = `
[data-slot="sidebar-wrapper"] { box-sizing: border-box !important; padding-top: ${STRIP} !important; }
[data-slot="sidebar-wrapper"]::before {
  content: ""; position: fixed; inset: 0 0 auto 0; height: ${STRIP}; -webkit-app-region: drag;
}
[data-slot="sidebar-container"] { top: ${STRIP} !important; bottom: 0 !important; height: auto !important; }
[data-slot="sidebar"][data-mobile="true"], .fixed.inset-0.h-dvh { padding-top: ${STRIP} !important; }
[class*="top-[env(titlebar-area-y"] { margin-top: ${STRIP} !important; }
`;

type Page = Pick<WebContents, "executeJavaScript" | "insertCSS">;

/**
 * Keeps a Mac's traffic lights off a board of a Cortex from before the web app made room for them: the app may be newer than
 * the Cortex it shows. Asked of each page once its HTML is there; the style goes with the page.
 */
export async function reserveTitleBar(page: Page, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform !== "darwin") return;
  try {
    if ((await page.executeJavaScript(MAKES_ROOM)) !== false) return;
    await page.insertCSS(STRIP_CSS);
  } catch {
    // The page went away meanwhile, and the next one is asked again.
  }
}
