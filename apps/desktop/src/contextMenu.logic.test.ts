import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";
import { contextMenuItems, type Clicked, type ContextMenuActions } from "./contextMenu.logic.ts";

const APP = "https://app.invalid";
const NOTHING: Clicked = {
  misspelledWord: "",
  dictionarySuggestions: [],
  isEditable: false,
  selectionText: "",
  linkURL: "",
  editFlags: { canUndo: false, canRedo: false, canCut: false, canCopy: false, canPaste: false, canSelectAll: false },
};
const EDIT_LABELS = ["Undo", "Redo", "-", "Cut", "Copy", "Paste", "-", "Select all"];

const actions = () => ({
  replaceMisspelling: vi.fn<ContextMenuActions["replaceMisspelling"]>(),
  addToDictionary: vi.fn<ContextMenuActions["addToDictionary"]>(),
  copyLink: vi.fn<ContextMenuActions["copyLink"]>(),
});
const menu = (clicked: Partial<Clicked>, on = actions()) => contextMenuItems({ ...NOTHING, ...clicked }, on, APP);
const labels = (items: MenuItemConstructorOptions[]) =>
  items.map((item) => (item.type === "separator" ? "-" : item.label));
const click = (items: MenuItemConstructorOptions[], label: string) =>
  (items.find((item) => item.label === label)?.click as (() => void) | undefined)?.();

describe("contextMenuItems", () => {
  it("offers nothing away from text, a link and a selection", () => {
    expect(menu({})).toEqual([]);
    expect(menu({ selectionText: "  \n" })).toEqual([]);
  });

  it("puts up to five suggestions and Add to dictionary above the editing items", () => {
    const on = actions();
    const items = menu(
      { isEditable: true, misspelledWord: "teh", dictionarySuggestions: ["the", "tech", "ten", "tea", "eh", "meh"] },
      on,
    );
    expect(labels(items)).toEqual(["the", "tech", "ten", "tea", "eh", "-", "Add to dictionary", "-", ...EDIT_LABELS]);
    click(items, "tech");
    expect(on.replaceMisspelling).toHaveBeenCalledWith("tech");
    click(items, "Add to dictionary");
    expect(on.addToDictionary).toHaveBeenCalledWith("teh");
  });

  it("says when there are no suggestions, and still offers the dictionary", () => {
    const items = menu({ isEditable: true, misspelledWord: "xqzzt" });
    expect(items[0]).toEqual({ label: "No suggestions", enabled: false });
    expect(labels(items)).toContain("Add to dictionary");
  });

  it("keeps an & in a suggestion", () => {
    const on = actions();
    const items = menu({ isEditable: true, misspelledWord: "R&d", dictionarySuggestions: ["R&D"] }, on);
    expect(items[0]!.label).toBe("R&&D");
    click(items, "R&&D");
    expect(on.replaceMisspelling).toHaveBeenCalledWith("R&D");
  });

  it("greys out what a text field can't do now", () => {
    const items = menu({ isEditable: true, editFlags: { ...NOTHING.editFlags, canPaste: true, canUndo: true } });
    expect(labels(items)).toEqual(EDIT_LABELS);
    const enabled = items.filter((item) => item.enabled).map((item) => item.role);
    expect(enabled).toEqual(["undo", "paste"]);
  });

  it("offers Copy on selected text", () => {
    const items = menu({ selectionText: "some text", editFlags: { ...NOTHING.editFlags, canCopy: true } });
    expect(items).toEqual([{ role: "copy", label: "Copy", enabled: true }]);
  });

  it("offers Copy link on a link, but not on the app's own buttons or a script", () => {
    const on = actions();
    const items = menu({ linkURL: "https://example.com/a?b=1" }, on);
    expect(labels(items)).toEqual(["Copy link"]);
    click(items, "Copy link");
    expect(on.copyLink).toHaveBeenCalledWith("https://example.com/a?b=1");
    expect(menu({ linkURL: `${APP}/connect` })).toEqual([]);
    expect(menu({ linkURL: "javascript:void 0" })).toEqual([]);
  });
});
