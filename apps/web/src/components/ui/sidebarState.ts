// Adapted from T3 Code (MIT) — see NOTICE.
export type ResponsiveSidebarState = "expanded" | "collapsed";

export const SIDEBAR_SIZES = ["full", "rail", "hidden"] as const;
/** Full, a rail of icons, or out of sight. A phone has a sheet instead, whatever the size. */
export type SidebarSize = (typeof SIDEBAR_SIZES)[number];

export interface SidebarSizing {
  size: SidebarSize;
  /** What shows, or comes back when a hidden sidebar does. */
  shown: Exclude<SidebarSize, "hidden">;
}

export const DEFAULT_SIDEBAR_SIZING: SidebarSizing = { size: "full", shown: "full" };

/** The width of the rail in px (3rem). */
export const RAIL_WIDTH = 48;
/** Dragged narrower than this, the sidebar hides. */
const HIDE_BELOW = 24;

export function resolveSidebarState(input: {
  isMobile: boolean;
  size: SidebarSize;
  openMobile: boolean;
}): ResponsiveSidebarState {
  return (input.isMobile ? input.openMobile : input.size === "full") ? "expanded" : "collapsed";
}

export function withSize({ shown }: SidebarSizing, size: SidebarSize): SidebarSizing {
  return { size, shown: size === "hidden" ? shown : size };
}

/** The sidebar's button: between full and the rail (hidden, for a sidebar without one). Hidden, it comes back as it was. */
export function toggleSize(sizing: SidebarSizing, hasRail: boolean): SidebarSizing {
  if (sizing.size === "hidden") return withSize(sizing, sizing.shown);
  if (sizing.size === "rail") return withSize(sizing, "full");
  return withSize(sizing, hasRail ? "rail" : "hidden");
}

export function toggleHidden(sizing: SidebarSizing): SidebarSizing {
  return withSize(sizing, sizing.size === "hidden" ? sizing.shown : "hidden");
}

/** The size an edge dragged to `width` px gives: full until halfway between its least width and the rail's. */
export function sizeAtWidth(width: number, minWidth: number): SidebarSize {
  if (width < HIDE_BELOW) return "hidden";
  return width < (RAIL_WIDTH + minWidth) / 2 ? "rail" : "full";
}

/** The saved sizing, with anything it can't be put back to the default. */
export function readSidebarSizing(saved: unknown): SidebarSizing {
  const { size, shown } = (saved ?? {}) as Partial<Record<keyof SidebarSizing, unknown>>;
  const known = SIDEBAR_SIZES.find((s) => s === size) ?? DEFAULT_SIDEBAR_SIZING.size;
  return withSize({ size: known, shown: shown === "rail" ? "rail" : "full" }, known);
}
