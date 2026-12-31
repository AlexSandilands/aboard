import { APP_RESULTS, type AppSettings, type UpdateSettingsInput } from "@repo/contracts";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { DEFAULT_CARD_LAYOUT, isOff } from "~/components/board/cardLayout.logic";
import { holdDraft } from "~/lib/drafts";
import { queryDefaults } from "~/state/queryDefaults";
import { settingsWriteOptions } from "~/state/settingsWrites";
import { DEFAULT_APPEARANCE_PREFS } from "~/theme/appearance.logic";
import { addRow, removeAdded, useAddingStore } from "~/components/task/adding.logic";
import { TIDE_THEME } from "~/theme/aboardPalettes";
import type { ThemeDefinition } from "~/theme/palettes";
import type { ThemeSelection } from "~/theme/themeState.logic";
import {
  answerAsk,
  changeLook,
  lookState,
  pickTheme,
  themeState,
  unsavedWork,
  type Look,
  type PageLook,
} from "./appearanceAsk.logic";
import { createLeaving } from "./leaving.logic";

const NOW: ThemeSelection = { mode: "dark", themeId: "bridge", halves: { light: "ocean" } };
const { variants: _, ...oneSided } = TIDE_THEME;
const custom = (id: string, label: string): ThemeDefinition => ({ ...oneSided, id, label, appearance: "dark" });
const MINE = custom("mine", "Mine");

describe("picking a theme", () => {
  it("takes a name in any case or an id, for light and dark, and leaves the mode alone", () => {
    const tide = { mode: "dark", themeId: "tide", halves: {} };
    expect(pickTheme({ name: "TIDE" }, NOW, [])).toEqual({ ok: true, value: tide });
    expect(pickTheme({ name: "tide", system: true }, NOW, [])).toEqual({
      ok: true,
      value: { ...tide, mode: "system" },
    });
    // T3 Code is the board's own colours, saved as no theme.
    for (const name of ["t3 code", "t3-code"]) {
      expect(pickTheme({ name }, NOW, [])).toMatchObject({ value: { themeId: null } });
    }
  });

  it("changes only the mode when no theme is named", () => {
    expect(pickTheme({ light: true }, NOW, [])).toEqual({ ok: true, value: { ...NOW, mode: "light" } });
    expect(pickTheme({ light: true, dark: true }, NOW, [])).toMatchObject({ ok: false });
  });

  it("gives a theme with one side that side, and refuses it for the other", () => {
    expect(pickTheme({ name: "mine" }, NOW, [MINE])).toMatchObject({
      value: { themeId: "bridge", halves: { light: "ocean", dark: "mine" } },
    });
    expect(pickTheme({ name: "mine", light: true }, NOW, [MINE])).toEqual({
      ok: false,
      error: "Mine has no light colours.",
    });
  });

  it("names the themes for one it doesn't know, and the ids when two share a name", () => {
    expect(pickTheme({ name: "sepia" }, NOW, [MINE])).toMatchObject({ error: expect.stringMatching(/Tide.*Mine\.$/) });
    const twins = [MINE, custom("mine-2", "mine")];
    expect(pickTheme({ name: "MINE" }, NOW, twins)).toMatchObject({ error: expect.stringContaining("mine, mine-2") });
    expect(pickTheme({ name: "mine-2" }, NOW, twins)).toMatchObject({ value: { halves: { dark: "mine-2" } } });
  });

  it("says what is on for each side, and lists all there are", () => {
    const state = themeState(NOW, "dark", [MINE]);
    expect(APP_RESULTS["app theme"].parse(state)).toEqual(state);
    expect(state).toMatchObject({ mode: "dark", light: { name: "Ocean" }, dark: { id: "bridge" } });
    expect(state.themes.at(-1)).toEqual({ id: "mine", name: "Mine", sides: ["dark"], own: true });
    expect(themeState({ ...NOW, themeId: null, halves: {} }, "dark", []).dark).toEqual({
      id: "t3-code",
      name: "T3 Code",
    });
  });
});

describe("changing the look", () => {
  const LOOK: Look = { prefs: DEFAULT_APPEARANCE_PREFS, card: DEFAULT_CARD_LAYOUT };
  const fonts = {
    available: (f: string) => ["Inter", "Fira Code"].includes(f),
    monospace: (f: string) => f === "Fira Code",
  };
  const change = (args: Parameters<typeof changeLook>[0]) => changeLook(args, LOOK, fonts);

  it("saves what Settings would save, on its slider's steps", () => {
    expect(
      change({
        contrast: 113,
        glass: 40,
        animations: 0,
        smoothMotion: "off",
        zoom: "off",
        font: "Inter",
        fontSize: 15,
      }),
    ).toMatchObject({
      value: {
        prefs: {
          contrast: 115,
          glassOpacity: 40,
          panelAnimationMs: 0,
          boardMotion: "reflow",
          windowZoom: false,
          fontSans: "Inter",
          fontSize: 15,
        },
      },
    });
  });

  it("refuses what Settings wouldn't let you pick", () => {
    expect(change({ contrast: 400 })).toEqual({ ok: false, error: "Contrast goes from 50 to 200%, in steps of 5." });
    expect(change({ fontSize: 4 })).toEqual({ ok: false, error: "Interface size goes from 12 to 20 px." });
    expect(change({ font: "Intre" })).toMatchObject({ error: expect.stringContaining("no font called Intre") });
    expect(change({ monoFont: "Inter" })).toMatchObject({ error: expect.stringContaining("isn't a monospace") });
    expect(change({ monoFont: "Fira Code" })).toMatchObject({ ok: true });
  });

  it("puts the standard font back", () => {
    const inter = { ...LOOK, prefs: { ...LOOK.prefs, fontSans: "Inter" } };
    expect(changeLook({ font: "default" }, inter, fonts)).toMatchObject({ value: { prefs: { fontSans: "" } } });
  });

  it("takes parts off the card and puts them back, but for those always on it", () => {
    const off = change({ cardHide: ["labels", "Due date"] });
    if (!off.ok) throw new Error(off.error);
    expect(off.value.card.hidden).toEqual(["labels", "due"]);
    const on = changeLook({ cardShow: ["LABELS"] }, off.value, fonts);
    expect(on.ok && isOff(on.value.card, "labels")).toBe(false);
    expect(change({ cardHide: ["number"] })).toEqual({ ok: false, error: "Number is always on the card." });
    expect(change({ cardHide: ["labels"], cardShow: ["labels"] })).toMatchObject({ ok: false });
    expect(change({ cardShow: ["price"] })).toMatchObject({ error: expect.stringContaining("labels") });
  });

  it("lists each setting under its flag, with what it takes", () => {
    const state = lookState(LOOK);
    expect(APP_RESULTS["app look"].parse(state)).toEqual(state);
    expect(state.settings.every((s) => s.value === s.standard)).toBe(true);
    expect(state.settings.find((s) => s.key === "font")).toMatchObject({ value: "default" });
    expect(state.card.find((p) => p.id === "number")).toMatchObject({ on: true, always: true });
  });
});

describe("answering the command line", () => {
  function setup() {
    let selection = NOW;
    let look: Look = { prefs: DEFAULT_APPEARANCE_PREFS, card: DEFAULT_CARD_LAYOUT };
    let saves = 0;
    const queryClient = new QueryClient({ defaultOptions: queryDefaults });
    /** What somebody types gets nowhere while the page is on its way out. */
    let takesInput = true;
    const leaving = createLeaving(() => {
      takesInput = false;
      return () => void (takesInput = true);
    });
    const page: PageLook = {
      theme: () => ({ selection, shown: "dark", custom: [] }),
      saveTheme: (next) => void (saves++, (selection = next)),
      look: () => look,
      saveLook: (next) => void (saves++, (look = next)),
      fonts: { available: () => false, monospace: () => false },
      unsaved: () => unsavedWork(queryClient, null),
      ...leaving,
    };
    return {
      queryClient,
      ask: (ask: unknown) => answerAsk(ask, page),
      saves: () => saves,
      takesInput: () => takesInput,
    };
  }

  it("saves a change and answers with how things are then", () => {
    const { ask, saves } = setup();
    expect(ask({ command: "app theme", args: { name: "tide", light: true } })).toMatchObject({
      ok: true,
      data: { mode: "light", light: { id: "tide" } },
    });
    const look = ask({ command: "app look", args: { glass: 60 } });
    expect(look.ok && look.data).toMatchObject({
      settings: expect.arrayContaining([expect.objectContaining({ key: "glass", value: 60 })]),
    });
    expect(saves()).toBe(2);
  });

  it("says whether an editor holds something unsaved, for a switch to another board", () => {
    const { ask } = setup();
    const letGo = holdDraft();
    expect(ask({ command: "leave" })).toEqual({ ok: true, data: { unsaved: true } });
    letGo();
    expect(ask({ command: "leave" })).toEqual({ ok: true, data: { unsaved: false } });
  });

  it("takes no input once it said it can go, so nothing is typed while the next page loads, until it hears it stays", () => {
    const { ask, takesInput } = setup();
    const letGo = holdDraft();
    ask({ command: "leave" });
    expect(takesInput()).toBe(true);
    letGo();
    ask({ command: "leave" });
    expect(takesInput()).toBe(false);
    expect(ask({ command: "stay" })).toMatchObject({ ok: true });
    expect(takesInput()).toBe(true);
    // One that never left has nothing to give back.
    expect(ask({ command: "stay" })).toMatchObject({ ok: true });
  });

  it("counts what was added to a plan and isn't saved, with no editor open for it", async () => {
    const { ask } = setup();
    const unsaved = () => ask({ command: "leave" });
    const settle = () => new Promise((resolve) => setTimeout(resolve));
    const answers: { save: () => void; refuse: () => void }[] = [];
    const save = () =>
      new Promise<void>((resolve, reject) => answers.push({ save: resolve, refuse: () => reject(new Error("no")) }));
    addRow("phase", "one", save);
    addRow("phase", "two", save);
    await settle();
    answers[0]!.save();
    await settle();
    // The second waited for the first, and is on its way now.
    expect(unsaved()).toMatchObject({ data: { unsaved: true } });
    answers[1]!.refuse();
    await settle();
    expect(unsaved()).toMatchObject({ data: { unsaved: true } });
    removeAdded("phase", useAddingStore.getState().rows["phase"]![0]!.key);
    expect(unsaved()).toMatchObject({ data: { unsaved: false } });
    addRow("phase", "three", save);
    await settle();
    expect(unsaved()).toMatchObject({ data: { unsaved: true } });
    answers[2]!.save();
    await settle();
    expect(unsaved()).toMatchObject({ data: { unsaved: false } });
  });

  it("counts a save under way and one that waits for it, with no editor open, until each went through or failed", async () => {
    const { ask, queryClient } = setup();
    const unsaved = () => ask({ command: "leave" });
    const settle = () => new Promise((resolve) => setTimeout(resolve));
    const sent: { save: () => void; refuse: () => void }[] = [];
    const options = settingsWriteOptions(
      queryClient,
      () =>
        new Promise<AppSettings>((resolve, reject) =>
          sent.push({ save: () => resolve({} as AppSettings), refuse: () => reject(new Error("no")) }),
        ),
      () => {},
    );
    const write = (input: UpdateSettingsInput) =>
      void queryClient
        .getMutationCache()
        .build(queryClient, options)
        .execute(input)
        .catch(() => {});
    expect(unsaved()).toMatchObject({ data: { unsaved: false } });
    write({});
    write({});
    await settle();
    expect(sent).toHaveLength(1);
    expect(unsaved()).toMatchObject({ data: { unsaved: true } });
    sent[0]!.save();
    await settle();
    // The second is sent only now.
    expect(sent).toHaveLength(2);
    expect(unsaved()).toMatchObject({ data: { unsaved: true } });
    sent[1]!.refuse();
    await settle();
    expect(unsaved()).toMatchObject({ data: { unsaved: false } });
  });

  it("saves nothing when only asked, when refused, or for what it doesn't know", () => {
    const { ask, saves } = setup();
    expect(ask({ command: "app theme", args: {} })).toMatchObject({ ok: true, data: { mode: "dark" } });
    expect(ask({ command: "app look", args: {} })).toMatchObject({ ok: true });
    // The font isn't there, so the contrast stays as it was too.
    expect(ask({ command: "app look", args: { contrast: 120, font: "Inter" } })).toMatchObject({ ok: false });
    expect(ask({ command: "app theme", args: { name: "sepia" } })).toMatchObject({ ok: false });
    for (const other of [{ command: "app look", args: { shadows: 4 } }, { command: "app tray", args: {} }, null]) {
      expect(ask(other)).toMatchObject({ ok: false, error: expect.stringContaining("Update the server") });
    }
    expect(saves()).toBe(0);
  });
});
