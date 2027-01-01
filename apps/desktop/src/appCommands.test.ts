import {
  type AppAnswer,
  type DesktopBoardChoice,
  type DesktopBoards,
  type DesktopListedBoard,
  type DesktopUpdateState,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createAppCommands, installQuestion, type AppCommandsDeps } from "./appCommands.ts";
import { readPrefs, trayIconStyles, type DesktopPrefs } from "./desktopPrefs.ts";
import type { PageLoad } from "./pageLoad.ts";
import type { ShellPage } from "./shellPage.logic.ts";

const URL = "https://board.example.com";
const board = (id: string, name: string, over: Partial<DesktopListedBoard> = {}): DesktopListedBoard => ({
  id,
  name,
  color: 200,
  archived: false,
  isDefault: false,
  ...over,
});
const UPDATE: DesktopUpdateState = {
  mode: "self-update",
  disabledReason: null,
  currentVersion: "1.0.0",
  autoCheck: true,
  status: "idle",
  version: null,
  percent: null,
  checkedAt: null,
  error: null,
  noticeVia: null,
  insiders: false,
  insidersFrom: "setting",
};

interface Setup {
  boards?: Partial<DesktopBoards>;
  page?: ShellPage;
  update?: Partial<DesktopUpdateState>;
  /** What a check finds. */
  finds?: Partial<DesktopUpdateState>;
  /** How each load of a board's page goes, and what the window shows then. After the last, they load. */
  loads?: { ends: PageLoad; page?: ShellPage; shown?: string; until?: Promise<void> }[];
  /** A choice of the server is under way. */
  choosing?: boolean;
  /** What the page says when it is asked whether it can go. */
  leave?: AppAnswer;
  deps?: Partial<AppCommandsDeps>;
}

function setup({ boards: over, page, update, finds, loads = [], choosing = false, leave, deps }: Setup = {}) {
  const did: string[] = [];
  // A folder without prefs gives the standard ones.
  let prefs: DesktopPrefs = readPrefs("/nonexistent");
  let state = { ...UPDATE, ...update };
  let shellPage = page ?? null;
  let onScreen: DesktopBoardChoice | null = page ? null : { board: null };
  let boards: DesktopBoards = {
    shown: { board: null },
    cortexUrl: URL,
    list: {
      status: "ok",
      boards: [board("home0001", "Home", { isDefault: true }), board("work0001", "My work")],
      error: null,
    },
    signIn: { status: "idle", error: null },
    ...over,
  };
  let answerDialog: (yes: boolean) => void = () => {};
  const run = createAppCommands({
    prefs: () => prefs,
    boards: () => boards,
    refreshBoards: async () => void did.push("refresh"),
    shellPage: () => shellPage,
    onScreen: () => onScreen,
    choosingServer: () => choosing || shellPage?.kind === "cortex-address",
    windowOpen: () => true,
    showWindow: () => void did.push("window"),
    openBoard: async (choice) => {
      did.push(`open ${choice.board}`);
      const load = loads.shift();
      await load?.until;
      const ends = load?.ends ?? { outcome: "loaded" };
      // Nothing came, so what was there still is.
      if (ends.outcome === "stopped") return ends;
      shellPage = load?.page ?? null;
      onScreen = ends.outcome === "loaded" ? (load?.shown ? { board: load.shown } : choice) : null;
      if (onScreen) boards = { ...boards, shown: onScreen };
      return ends;
    },
    setTrayIcon: (trayIcon) => (prefs = { ...prefs, trayIcon }),
    trayIcons: trayIconStyles("linux"),
    setShowReleaseNotes: (showReleaseNotes) => (prefs = { ...prefs, showReleaseNotes }),
    setInsiders: (insiders) => (state = { ...state, insiders }),
    setAutoCheckUpdates: (autoCheck) => (state = { ...state, autoCheck }),
    updates: {
      state: () => state,
      check: () => {
        did.push("check");
        state = { ...state, ...finds };
      },
      checked: async () => {},
      install: () => void did.push("install"),
    },
    askUser: ({ message }) => {
      did.push(`ask ${message}`);
      return new Promise((resolve) => (answerDialog = resolve));
    },
    askPage: async (ask) => {
      if (ask.command === "stay") did.push("stay");
      if (ask.command !== "leave") return { ok: true, data: ask };
      did.push("leave?");
      return leave ?? { ok: true, data: { unsaved: false } };
    },
    isDark: () => false,
    checkMs: 20,
    ...deps,
  });
  return {
    run,
    did,
    answer: (yes: boolean) => answerDialog(yes),
    found: (next: typeof finds) => (state = { ...state, ...next }),
  };
}

describe("app show", () => {
  it("leaves the window alone while something in it isn't saved, or the page doesn't say", async () => {
    const dirty = setup({ leave: { ok: true, data: { unsaved: true } } });
    expect(await dirty.run({ command: "app show", args: { board: "My work" } })).toMatchObject({
      ok: false,
      code: "UNSAVED",
      error: expect.stringContaining("may not be saved"),
    });
    expect(dirty.did).toEqual(["refresh", "leave?", "stay"]);
    const silent = setup({ leave: { ok: false, code: "NO_ANSWER", error: "The board didn't answer." } });
    expect(await silent.run({ command: "app show", args: { board: "My work" } })).toMatchObject({ code: "NO_ANSWER" });
    // It may have answered a moment too late, and take no input since.
    expect(silent.did).toEqual(["refresh", "leave?", "stay"]);
  });
});

describe("app update", () => {
  const request = { command: "app update", args: {} } as const;
  const READY = { status: "ready", version: "1.1.0" } as const;

  it("asks the user in the app, and installs only once they say yes", async () => {
    const { run, did, answer } = setup({ update: READY });
    expect(await run(request)).toMatchObject({ ok: true, data: { asks: true, update: READY } });
    const asked = ["check", "window", `ask ${installQuestion("1.1.0").message}`];
    expect(did).toEqual(asked);
    // Asking again brings the window up, not a second dialog.
    await run(request);
    expect(did).toEqual([...asked, "check", "window"]);
    answer(true);
    await new Promise(setImmediate);
    expect(did.at(-1)).toBe("install");
  });

  it("installs nothing when they say no, or once another version took its place", async () => {
    const no = setup({ update: READY });
    await no.run(request);
    no.answer(false);
    const other = setup({ update: READY });
    await other.run(request);
    other.found({ version: "1.2.0" });
    other.answer(true);
    await new Promise(setImmediate);
    expect([...no.did, ...other.did]).not.toContain("install");
  });
});
