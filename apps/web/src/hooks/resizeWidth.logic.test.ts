import { describe, expect, it } from "vitest";
import { chosenWidth, dragStartWidth, roomBesideSidebar, sidebarDragStart, sidebarMayBe } from "./resizeWidth.logic";

describe("dragging a docked panel's edge", () => {
  it("starts from the width that is drawn when there is no room for the one that was chosen", () => {
    expect(dragStartWidth(540, 478)).toBe(478);
    expect(dragStartWidth(540, 540)).toBe(540);
  });

  it("starts from the chosen width when the drawn one is rounded up or unknown", () => {
    expect(dragStartWidth(540.4, 541)).toBe(540.4);
    expect(dragStartWidth(540, undefined)).toBe(540);
  });

  it("saves what a drag ends at", () => {
    expect(chosenWidth(478, 418, true)).toBe(418);
  });

  it("keeps the saved width after a tap, or a drag that had no room to change it", () => {
    expect(chosenWidth(478, 478, false)).toBeNull();
    expect(chosenWidth(478, 479, false)).toBeNull();
    expect(chosenWidth(288, 288, true)).toBeNull();
  });
});

describe("dragging the sidebar's edge on a phone on its side", () => {
  // An iPhone at 852 px, with the notch at one side and rounded corners at the other.
  const phone = { window: 852, notch: 59, endInset: 59, min: 480 };

  it("starts without the notch, so that no touch adds it to the width", () => {
    expect(sidebarDragStart(315, 59)).toBe(256);
    expect(sidebarDragStart(256, 0)).toBe(256);
  });

  it("leaves both insets out of the page's room", () => {
    expect(roomBesideSidebar({ ...phone, sidebar: 256 })).toBe(478);
  });

  it("widens only while the page keeps its room between the insets", () => {
    expect(sidebarMayBe({ ...phone, current: 240, next: 254 })).toBe(true);
    expect(sidebarMayBe({ ...phone, current: 240, next: 255 })).toBe(false);
    expect(sidebarMayBe({ ...phone, notch: 0, endInset: 0, current: 240, next: 372 })).toBe(true);
  });

  it("narrows even where the page is already short of room", () => {
    expect(sidebarMayBe({ ...phone, current: 300, next: 280 })).toBe(true);
  });
});
