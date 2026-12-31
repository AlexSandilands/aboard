import { fileURLToPath } from "node:url";
import { nativeImage, type NativeImage } from "electron";
import type { TrayIconStyle } from "./desktopPrefs.ts";

/** Rasterised from the web favicon by `scripts/build.ts`; inside the asar when packaged. */
const ICONS_DIR = fileURLToPath(new URL("./icons/", import.meta.url));

/** Window and taskbar icon. */
export function appIcon(): NativeImage {
  return nativeImage.createFromPath(`${ICONS_DIR}icon.png`);
}

/**
 * Tray icon, with a red dot while something is unread; Electron also loads the `@1.5x`/`@2x` files next to it for
 * high-DPI displays. A Mac has one for every style, which macOS draws in the menu bar's own colour.
 */
export function trayIcon(style: TrayIconStyle, unread = false): NativeImage {
  if (process.platform === "darwin") {
    return nativeImage.createFromPath(`${ICONS_DIR}tray${unread ? "Unread" : ""}Template.png`);
  }
  const prefix = style === "colour" ? "tray" : `tray-${style}`;
  return nativeImage.createFromPath(`${ICONS_DIR}${prefix}${unread ? "-unread" : ""}.png`);
}

export type MenuIconName =
  | "app-window"
  | "copy"
  | "palette"
  | "rotate-cw"
  | "power"
  | "square"
  | "square-check"
  | "search"
  | "server"
  | "download"
  | "rocket"
  | "external-link"
  | "check"
  | "layout-grid"
  | "log-in";

/**
 * A menu item's icon, drawn for a light or a dark menu; the `@2x` file next to it serves high-DPI displays. macOS
 * colours it like the item's text, also while the item is highlighted.
 */
export function menuIcon(name: MenuIconName, dark: boolean): NativeImage {
  const icon = nativeImage.createFromPath(`${ICONS_DIR}menu/${dark ? "dark" : "light"}/${name}.png`);
  if (process.platform === "darwin") icon.setTemplateImage(true);
  return icon;
}
