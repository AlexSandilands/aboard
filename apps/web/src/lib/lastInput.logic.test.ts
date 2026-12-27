import { describe, expect, it } from "vitest";
import { isKeyboardNavigation, type KeyPress } from "./lastInput.logic";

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
});
