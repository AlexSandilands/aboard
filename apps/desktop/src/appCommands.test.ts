import {
  APP_RESULTS,
  BRAND,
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

type Load = NonNullable<Setup["loads"]>[number];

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

describe("app status", () => {
  it("says what the tray shows", async () => {
    const { run, did } = setup();
    expect(await run({ command: "app status", args: {} })).toEqual({
      ok: true,
      data: {
        version: BRAND.version,
        server: URL,
        boards: [
          { id: "home0001", name: "Home", shown: true },
          { id: "work0001", name: "My work", shown: false },
        ],
        notShown: null,
        windowOpen: true,
        trayIcon: "colour",
        releaseNotes: true,
        update: UPDATE,
      },
    });
    expect(did).toEqual([]);
  });

  it("shows no board as on screen while the app's own page is, and says why", async () => {
    const { run } = setup({ page: { kind: "unreachable", cortexUrl: URL, error: "no route", canChoose: true } });
    expect(await run({ command: "app status", args: {} })).toMatchObject({
      data: {
        boards: [{ shown: false }, { shown: false }],
        notShown: `The server at ${URL} can't be reached: no route.`,
      },
    });
  });
});

describe("why no board is on screen", () => {
  it("is one short line the command line can read, without the server's log", async () => {
    const log = Array.from({ length: 40 }, (_, i) => `    at step${i} (/opt/app/server.mjs:${i}:1)`).join("\n");
    const page: ShellPage = {
      kind: "cortex-stopped",
      error: `The server stopped.\n\nError: boom\n${log}`,
      canRestart: true,
      canChoose: true,
    };
    const answer = await setup({ page }).run({ command: "app status", args: {} });
    const data = APP_RESULTS["app status"].parse(answer.ok && answer.data);
    expect(data.notShown).toBe("This computer's server isn't running: The server stopped. The app's window says more.");
  });
});

describe("app show", () => {
  it("finds a board by its name in any case or its id, and shows the window", async () => {
    const { run, did } = setup();
    expect(await run({ command: "app show", args: { board: "my WORK" } })).toEqual({
      ok: true,
      data: { board: { id: "work0001", name: "My work", shown: true } },
    });
    expect(did).toEqual(["refresh", "leave?", "window", "open work0001"]);
    await run({ command: "app show", args: { board: "home0001" } });
    // The default board opens at the server's start page.
    expect(did.at(-1)).toBe("open null");
  });

  it("doesn't load the board on screen again", async () => {
    const { run, did } = setup();
    expect(await run({ command: "app show", args: { board: "Home" } })).toMatchObject({ ok: true });
    expect(did).toEqual(["refresh", "window"]);
  });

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

  it("asks no page when the app's own is on screen, or there is no window yet", async () => {
    const own = setup({ page: { kind: "unreachable", cortexUrl: URL, error: "no route", canChoose: true } });
    expect(await own.run({ command: "app show", args: { board: "Home" } })).toMatchObject({ ok: true });
    expect(own.did).toEqual(["refresh", "window", "open null"]);
    const none = setup({ leave: { ok: false, code: "NO_PAGE", error: "The app shows no board now." } });
    expect(await none.run({ command: "app show", args: { board: "My work" } })).toMatchObject({ ok: true });
  });

  it("fails when the board's page doesn't load, though the server listed the board", async () => {
    const show = (load: Load) => setup({ loads: [load] }).run({ command: "app show", args: { board: "My work" } });
    const page: ShellPage = { kind: "unreachable", cortexUrl: URL, error: "ERR_CONNECTION_RESET", canChoose: true };
    expect(await show({ ends: { outcome: "failed", error: "ERR_CONNECTION_RESET" }, page })).toEqual({
      ok: false,
      code: "NO_BOARDS",
      error: `The server at ${URL} can't be reached: ERR_CONNECTION_RESET.`,
    });
    expect(await show({ ends: { outcome: "failed", error: "HTTP 502" } })).toMatchObject({
      code: "NOT_LOADED",
      error: "My work couldn't be loaded: HTTP 502.",
    });
    expect(await show({ ends: { outcome: "loading" } })).toMatchObject({ code: "STILL_LOADING" });
  });

  it("tries again for the same board or another after one that failed, and doesn't call it shown", async () => {
    const page: ShellPage = { kind: "unreachable", cortexUrl: URL, error: "HTTP 502", canChoose: true };
    const failed: Load = { ends: { outcome: "failed", error: "HTTP 502" }, page };
    const { run, did } = setup({ loads: [failed, failed] });
    const show = (named: string) => run({ command: "app show", args: { board: named } });
    expect(await show("My work")).toMatchObject({ ok: false, error: expect.stringContaining("HTTP 502") });
    expect(await run({ command: "app status", args: {} })).toMatchObject({
      data: { boards: [{ shown: false }, { shown: false }], notShown: expect.stringContaining("HTTP 502") },
    });
    expect(await show("My work")).toMatchObject({ ok: false, code: "NO_BOARDS" });
    expect(await show("My work")).toMatchObject({ ok: true });
    expect(did.filter((d) => d.startsWith("open"))).toEqual(["open work0001", "open work0001", "open work0001"]);
    // There is no page to ask while the app's own is on screen.
    expect(did.filter((d) => d === "leave?")).toHaveLength(1);
    expect(await show("Home")).toMatchObject({ ok: true });
  });

  it("waits for a board that is on its way when it is asked for again, and refuses another meanwhile", async () => {
    let arrive = () => {};
    const until = new Promise<void>((resolve) => (arrive = resolve));
    const { run, did } = setup({ loads: [{ ends: { outcome: "loaded" }, until }] });
    const show = (named: string) => run({ command: "app show", args: { board: named } });
    const first = show("My work");
    await new Promise(setImmediate);
    let answered = false;
    const second = show("work0001").finally(() => (answered = true));
    expect(await show("Home")).toMatchObject({ ok: false, code: "BUSY", error: expect.stringContaining("My work") });
    expect(await run({ command: "app status", args: {} })).toMatchObject({
      data: { boards: [{ shown: true }, { shown: false }] },
    });
    expect(answered).toBe(false);
    arrive();
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: true });
    expect(did.filter((d) => d.startsWith("open") || d === "leave?")).toEqual(["leave?", "open work0001"]);
  });

  it("gives the page back when the board doesn't come in time", async () => {
    const { run, did } = setup({ loads: [{ ends: { outcome: "stopped" } }] });
    expect(await run({ command: "app show", args: { board: "My work" } })).toMatchObject({ code: "TOO_SLOW" });
    expect(did).toEqual(["refresh", "leave?", "window", "open work0001", "stay"]);
    expect(await run({ command: "app status", args: {} })).toMatchObject({
      data: { boards: [{ shown: true }, { shown: false }] },
    });
  });

  it("leaves the app alone while somebody chooses where the server runs", async () => {
    const page: ShellPage = { kind: "cortex-address", address: "https://ot", error: null, checking: false };
    const form = setup({ page });
    expect(await form.run({ command: "app show", args: { board: "My work" } })).toMatchObject({
      ok: false,
      code: "CHOOSING",
    });
    expect(form.did).toEqual(["refresh"]);
    expect(await form.run({ command: "app status", args: {} })).toMatchObject({
      data: { server: URL, notShown: expect.stringContaining("choosing where the server runs") },
    });
    const starting = setup({ page: { kind: "cortex-starting" }, choosing: true });
    expect(await starting.run({ command: "app show", args: { board: "Home" } })).toMatchObject({ code: "CHOOSING" });
  });

  it("fails when another page took the place of the board", async () => {
    const show = (load: Load) => setup({ loads: [load] }).run({ command: "app show", args: { board: "My work" } });
    expect(await show({ ends: { outcome: "replaced" } })).toMatchObject({ ok: false, code: "REPLACED" });
    expect(await show({ ends: { outcome: "loaded" }, shown: "home0001" })).toMatchObject({ code: "REPLACED" });
  });

  it("names the boards there are, and opens nothing, for one it doesn't know", async () => {
    const { run, did } = setup();
    expect(await run({ command: "app show", args: { board: "Garden" } })).toEqual({
      ok: false,
      code: "NOT_FOUND",
      error: "The app has no board called Garden. It has: Home, My work.",
    });
    expect(did).toEqual(["refresh"]);
  });

  it("asks for the id when two have the name", async () => {
    const list = { status: "ok" as const, boards: [board("a0000001", "Work"), board("b0000001", "work")], error: null };
    expect(await setup({ boards: { list } }).run({ command: "app show", args: { board: "work" } })).toMatchObject({
      code: "AMBIGUOUS",
      error: expect.stringContaining("a0000001, b0000001"),
    });
  });

  it("says why there are no boards when the app isn't signed in", async () => {
    const { run } = setup({
      boards: { list: { status: "signed-out", boards: [], error: null } },
      page: { kind: "sign-in", cortexUrl: URL, status: "idle", error: null, canChoose: true },
    });
    expect(await run({ command: "app show", args: { board: "Home" } })).toMatchObject({
      code: "NO_BOARDS",
      error: expect.stringContaining("isn't signed in"),
    });
  });
});

describe("the app's switches", () => {
  it("says what they are, and changes them", async () => {
    const { run } = setup();
    expect(await run({ command: "app tray", args: {} })).toMatchObject({ data: { icon: "colour" } });
    expect(await run({ command: "app tray", args: { icon: "white" } })).toMatchObject({ data: { icon: "white" } });
    expect(await run({ command: "app release-notes", args: { show: "off" } })).toMatchObject({ data: { on: false } });
    expect(await run({ command: "app release-notes", args: {} })).toMatchObject({ data: { on: false } });
    expect(await run({ command: "app insiders", args: { get: "on" } })).toMatchObject({ data: { on: true } });
  });

  it("has no tray icon to choose on a Mac", async () => {
    const { run } = setup({ deps: { trayIcons: trayIconStyles("darwin") } });
    expect(await run({ command: "app tray", args: { icon: "white" } })).toMatchObject({ code: "NO_CHOICE" });
    expect(await run({ command: "app status", args: {} })).toMatchObject({ data: { trayIcon: "follows macOS" } });
  });

  it("leaves Insiders to the package that decides it", async () => {
    const { run } = setup({ update: { insidersFrom: "package", mode: "notice-only" } });
    expect(await run({ command: "app insiders", args: { get: "on" } })).toMatchObject({ code: "PACKAGE_DECIDES" });
    expect(await run({ command: "app insiders", args: { get: "off" } })).toMatchObject({ data: { on: false } });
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

  it("says in its question what a pre-release costs", () => {
    expect(installQuestion("1.1.0").detail).not.toContain("pre-release");
    expect(installQuestion("1.1.0-rc.1").detail).toMatch(/pre-release.*can't be undone/s);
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

  it("looks for one first, and says what it found", async () => {
    const { run, did } = setup({ finds: { status: "downloading", version: "1.1.0", percent: 0 } });
    expect(await run(request)).toMatchObject({ data: { asks: false, update: { status: "downloading" } } });
    expect(did).toEqual(["check"]);
  });

  it("doesn't wait for a check that takes too long", async () => {
    const updates = {
      state: () => UPDATE,
      check: () => {},
      checked: () => new Promise<void>(() => {}),
      install: () => {},
    };
    expect(await setup({ deps: { updates } }).run(request)).toMatchObject({ data: { asks: false } });
  });

  it("only sets the switch with --auto", async () => {
    const { run, did } = setup({ update: READY });
    expect(await run({ command: "app update", args: { auto: "off" } })).toMatchObject({
      data: { asks: false, update: { autoCheck: false } },
    });
    expect(did).toEqual([]);
  });

  it("says that a build has no updates", async () => {
    const { run } = setup({ update: { mode: "disabled", disabledReason: "dev shells" } });
    expect(await run(request)).toMatchObject({ code: "UPDATES_OFF", error: expect.stringContaining("dev shells") });
  });
});

describe("the theme and the look", () => {
  it("are the page's to answer", async () => {
    const ask = { command: "app look", args: { contrast: 120 } } as const;
    expect(await setup().run(ask)).toEqual({ ok: true, data: ask });
  });

  it("says which side is on screen itself, as the page still sees the forced one when it goes back to the system's", async () => {
    const page = { mode: "system", shown: "dark" };
    const { run } = setup({ deps: { askPage: async () => ({ ok: true, data: page }), isDark: () => false } });
    expect(await run({ command: "app theme", args: { system: true } })).toMatchObject({ data: { shown: "light" } });
    const refused = { ok: false as const, code: "REFUSED", error: "No." };
    const other = setup({ deps: { askPage: async () => refused } });
    expect(await other.run({ command: "app theme", args: {} })).toEqual(refused);
  });
});
