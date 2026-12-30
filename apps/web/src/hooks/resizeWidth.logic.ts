/** The width a panel's drag starts from: as it is drawn, where there is no room for the width that was chosen. */
export function dragStartWidth(chosen: number, drawn: number | undefined): number {
  return Math.min(chosen, drawn ?? chosen);
}

/**
 * The width a drag chose, to save. Null when it chose none, which keeps the one saved for a wider window: a tap, or a
 * drag that ends where it started, such as one with no room to go wider.
 */
export function chosenWidth(startWidth: number, finalWidth: number, moved: boolean): number | null {
  return moved && finalWidth !== startWidth ? finalWidth : null;
}

/** The width the sidebar's drag starts from: what is drawn without a phone's notch, which is no part of what is saved. */
export function sidebarDragStart(drawn: number, notch: number): number {
  return drawn - notch;
}

/** The room the page has beside a sidebar of `sidebar` px: neither a phone's notch nor its other side is any. */
export function roomBesideSidebar(input: { window: number; sidebar: number; notch: number; endInset: number }): number {
  return input.window - input.notch - input.sidebar - input.endInset;
}

/** Whether the sidebar may go from `current` to `next` px wide: always narrower, wider while the page keeps `min` px. */
export function sidebarMayBe(input: {
  current: number;
  next: number;
  window: number;
  notch: number;
  endInset: number;
  min: number;
}): boolean {
  return input.next <= input.current || roomBesideSidebar({ ...input, sidebar: input.next }) >= input.min;
}
