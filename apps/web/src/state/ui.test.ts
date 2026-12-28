import { storageKey } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAppearance, useListView, useReveal, useTaskPanelPrefs } from "./ui";

afterEach(() => {
  useReveal.setState({ request: null });
  useAppearance.setState({ scrollToTask: true });
  useTaskPanelPrefs.setState({ sections: {}, openedForVisit: [] });
});

describe("requestReveal", () => {
  it("makes no request when the scroll setting is off, unless the user asked for the jump", () => {
    useAppearance.setState({ scrollToTask: false });
    useReveal.getState().requestReveal("t");
    expect(useReveal.getState().request).toBeNull();
    useReveal.getState().requestReveal("t", { explicit: true });
    expect(useReveal.getState().request).toMatchObject({ taskId: "t", explicit: true });
  });

  it("marks a request made when a task opens as not explicit", () => {
    useReveal.getState().requestReveal("t");
    expect(useReveal.getState().request).toMatchObject({ taskId: "t", explicit: false });
  });
});

describe("section columns", () => {
  it("saves a moved section's column, and the reset clears it", () => {
    const prefs = () => useTaskPanelPrefs.getState();
    prefs().moveSectionToColumn("plan", "rail");
    expect(prefs().sections.columns).toEqual({ plan: "rail" });
    prefs().resetSections();
    expect(prefs().sections.columns).toBeUndefined();
  });
});

describe("sections a jump opened", () => {
  const prefs = () => useTaskPanelPrefs.getState();

  it("opens one without touching the saved choices, and its header takes that back", () => {
    useTaskPanelPrefs.setState({ sections: { collapsed: { links: true } } });
    const saved = prefs().sections;
    // Links starts open here and was collapsed by choice; Usage is collapsed by default; on another task, where Links
    // is empty and collapsed by default, collapsing it again must not clear the choice either.
    for (const [id, byDefault] of [
      ["links", false],
      ["usage", true],
      ["links", true],
    ] as const) {
      prefs().openForVisit(id);
      expect(prefs().openedForVisit).toEqual([id]);
      prefs().toggleSection(id, byDefault);
      expect(prefs().openedForVisit).toEqual([]);
      expect(prefs().sections).toBe(saved);
    }
  });

  it("collapses a section that was open before the jump on the first click", () => {
    prefs().openForVisit("plan");
    prefs().toggleSection("plan", false);
    expect(prefs().openedForVisit).toEqual([]);
    expect(prefs().sections.collapsed).toEqual({ plan: true });
    prefs().toggleSection("plan", false);
    expect(prefs().sections.collapsed).toEqual({});
  });

  it("forgets them on Collapse all, Reset and when the task closes", () => {
    for (const clear of [
      () => prefs().setAllSectionsCollapsed(true),
      () => prefs().resetSections(),
      () => prefs().endVisit(),
    ]) {
      prefs().openForVisit("logbook");
      clear();
      expect(prefs().openedForVisit).toEqual([]);
    }
  });
});

describe("the saved task panel prefs", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /** The store as a page load finds it, with `saved` in the browser's storage. */
  async function load(saved: object) {
    const items = new Map([[storageKey("task-panel"), JSON.stringify({ state: saved, version: 3 })]]);
    const localStorage = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    };
    vi.stubGlobal("localStorage", localStorage);
    vi.stubGlobal("window", { localStorage });
    vi.resetModules();
    const store = (await import("./ui")).useTaskPanelPrefs;
    return { store, stored: () => JSON.parse(items.get(storageKey("task-panel"))!).state };
  }

  it("shows the side nav for a layout saved before it existed, and keeps that layout", async () => {
    const { store, stored } = await load({ sections: { hidden: ["usage"] }, runsFolded: true });
    expect(store.getState()).toMatchObject({ showSideNav: true, runsFolded: true, sections: { hidden: ["usage"] } });
    store.getState().setShowSideNav(false);
    expect(stored()).toMatchObject({ showSideNav: false, sections: { hidden: ["usage"] } });
  });

  it("never saves the sections a jump opened", async () => {
    const { store, stored } = await load({ showSideNav: false, sections: { collapsed: { links: true } } });
    expect(store.getState().showSideNav).toBe(false);
    store.getState().openForVisit("links");
    expect(stored()).not.toHaveProperty("openedForVisit");
    expect(stored().sections).toEqual({ collapsed: { links: true } });
  });
});

describe("the list's sections", () => {
  it("folds one and puts it back to its default", () => {
    const list = () => useListView.getState();
    expect(list().view).toBeNull();
    list().setFolded("done", false, false);
    expect(list().folded).toEqual({ done: false });
    list().setFolded("done", true, false);
    expect(list().folded).toEqual({});
  });
});
