import { describe, expect, it } from "vitest";
import { isKeyboardNavigation, LastInputState, type KeyPress } from "./lastInput.logic";

const press = (key: string, more: Partial<KeyPress> = {}): KeyPress => ({
  key,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  isComposing: false,
  ...more,
});

describe("isKeyboardNavigation", () => {
  it.each([
    "Tab",
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "Home",
    "End",
    "PageUp",
    "PageDown",
    "Enter",
    " ",
  ])("counts %j on a button", (key) => {
    expect(isKeyboardNavigation(press(key), "other")).toBe(true);
  });

  it.each(["Escape", "Shift", "Control", "c", "?", "F5"])("leaves the last input alone for %j", (key) => {
    expect(isKeyboardNavigation(press(key), "other")).toBe(false);
  });

  it("leaves it alone for a shortcut, even one on a key that counts", () => {
    expect(isKeyboardNavigation(press("Enter", { ctrlKey: true }), "other")).toBe(false);
    expect(isKeyboardNavigation(press("Enter", { metaKey: true }), "other")).toBe(false);
    expect(isKeyboardNavigation(press("ArrowUp", { altKey: true }), "other")).toBe(false);
  });

  it("doesn't take writing for moving about", () => {
    expect(isKeyboardNavigation(press(" "), "line")).toBe(false);
    expect(isKeyboardNavigation(press("Enter", { isComposing: true }), "line")).toBe(false);
    expect(isKeyboardNavigation(press("Enter"), "multiline")).toBe(false);
    expect(isKeyboardNavigation(press("ArrowDown"), "multiline")).toBe(false);
  });

  it("counts picking from a search field's list, and leaving any field with Tab", () => {
    expect(isKeyboardNavigation(press("ArrowDown"), "line")).toBe(true);
    expect(isKeyboardNavigation(press("Enter"), "line")).toBe(true);
    expect(isKeyboardNavigation(press("Tab"), "multiline")).toBe(true);
  });

  it("counts Option+Tab on a Mac only, where Safari uses it to reach every control", () => {
    expect(isKeyboardNavigation(press("Tab", { altKey: true }), "other", true)).toBe(true);
    expect(isKeyboardNavigation(press("Tab", { altKey: true }), "other")).toBe(false);
    expect(isKeyboardNavigation(press("Tab", { altKey: true, metaKey: true }), "other", true)).toBe(false);
    expect(isKeyboardNavigation(press("ArrowUp", { altKey: true }), "other", true)).toBe(false);
  });
});

describe("LastInputState", () => {
  /** Clicked `button`, then went to the address bar or another window. */
  const away = () => {
    const state = new LastInputState();
    state.pointerDown();
    state.focus("button");
    state.leave("button");
    return state;
  };

  it("keeps the pointer when Esc closes a menu and focus goes back to its button", () => {
    const state = new LastInputState();
    state.pointerDown();
    state.focus("menu");
    state.keyDown(press("Escape"), "other");
    state.keyUp(press("Escape"));
    state.focus("button");
    expect(state.last).toBe("pointer");
  });

  it("takes focus arriving on something else as the keyboard's", () => {
    const state = away();
    state.focus("first link");
    expect(state.last).toBe("keyboard");
  });

  it("takes a Tab pressed outside as the keyboard's, though it lands on what had the focus", () => {
    const state = away();
    state.focus("button");
    expect(state.last).toBe("pointer");
    state.keyUp(press("Tab"));
    expect(state.last).toBe("keyboard");
  });

  it("keeps the pointer when the window is only switched away from and back", () => {
    const state = away();
    state.focus("button");
    state.keyUp(press("Alt"));
    state.focus("dialog");
    expect(state.last).toBe("pointer");
    const tabs = away();
    tabs.focus("button");
    // Ctrl+Tab between browser tabs, Ctrl let go of first.
    tabs.keyUp(press("Control"));
    tabs.keyUp(press("Tab"));
    expect(tabs.last).toBe("pointer");
  });

  it("keeps the pointer when a click brings the focus back", () => {
    const state = away();
    state.pointerDown();
    state.focus("other button");
    expect(state.last).toBe("pointer");
  });
});
