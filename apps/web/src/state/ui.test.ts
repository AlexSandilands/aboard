import { storageKey } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LAYOUT, normalizeSectionLayout } from "~/components/task/pageLayout.logic";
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

describe("the page's layout", () => {
  const prefs = () => useTaskPanelPrefs.getState();
  const layout = () => normalizeSectionLayout(prefs().sections);

  it("saves what was moved and hidden, and the reset clears it", () => {
    prefs().moveBlock("history", "description");
    prefs().moveBlockToColumn("plan", "rail");
    prefs().moveRow("logbook", "links");
    prefs().moveRowToGroup("review", "settings");
    prefs().setPartHidden("usage", true);
    expect(layout().blocks[0]).toBe("history");
    expect(layout().columns.plan).toBe("rail");
    expect(layout().rows.work).toEqual(["screenshots", "sessions", "logbook", "links", "relations"]);
    expect(layout().rows.settings).toEqual(["properties", "sail", "review"]);
    expect(layout().hidden).toEqual(["usage"]);
    prefs().setPartHidden("usage", false);
    expect(layout().hidden).toEqual([]);
    prefs().resetSections();
    expect(layout()).toEqual(DEFAULT_LAYOUT);
  });

  it("puts a cancelled drag back, and nothing else", () => {
    const before = layout();
    prefs().moveRowToGroup("logbook", "work", "links");
    prefs().setPartHidden("usage", true);
    prefs().restoreSections(before);
    expect(layout()).toEqual({ ...DEFAULT_LAYOUT, hidden: ["usage"] });
  });
});

describe("sections a jump opened", () => {
  const prefs = () => useTaskPanelPrefs.getState();

  it("opens one without touching the saved choices, and its header takes that back", () => {
    useTaskPanelPrefs.setState({ sections: { collapsed: { plan: true } } });
    const saved = prefs().sections;
    // Plan was folded by choice, Usage is folded by default.
    for (const id of ["plan", "usage"] as const) {
      prefs().openForVisit(id);
      expect(prefs().openedForVisit).toEqual([id]);
      prefs().toggleSection(id);
      expect(prefs().openedForVisit).toEqual([]);
      expect(prefs().sections).toBe(saved);
    }
  });

  it("folds a section that was open before the jump on the first click", () => {
    prefs().openForVisit("plan");
    prefs().toggleSection("plan");
    expect(prefs().openedForVisit).toEqual([]);
    expect(prefs().sections.collapsed).toEqual({ plan: true });
    prefs().toggleSection("plan");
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
  async function load(saved: object, version = 4) {
    const items = new Map([[storageKey("task-panel"), JSON.stringify({ state: saved, version })]]);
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

  it("starts everyone fresh once, keeping their pins", async () => {
    const old = {
      pinnedActions: ["plan"],
      sections: { order: ["logbook"], hidden: ["plan"], columns: { plan: "rail" } },
      showSideNav: true,
      runsFolded: true,
    };
    const { store, stored } = await load(old, 3);
    expect(store.getState()).toMatchObject({
      pinnedActions: ["plan"],
      sections: {},
      showSideNav: false,
      runsFolded: true,
    });
    store.getState().setPartHidden("usage", true);
    store.getState().setShowSideNav(true);
    expect(stored()).toMatchObject({ showSideNav: true, sections: { hidden: ["usage"] } });
  });

  it("keeps a layout saved since", async () => {
    const { store } = await load({ sections: { hidden: ["usage"] }, showSideNav: true });
    expect(store.getState()).toMatchObject({ sections: { hidden: ["usage"] }, showSideNav: true });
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
