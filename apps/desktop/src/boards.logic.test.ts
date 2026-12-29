import { BRAND, type DesktopBoardList } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  boardPageUrl,
  choiceOfUrl,
  cortexAuthPage,
  fromBoardOnScreen,
  healthVerdict,
  isCortexPage,
  isShown,
  listNote,
  listedBoards,
  notACortex,
  resolveChoice,
  saidBoard,
  shownName,
} from "./boards.logic.ts";

const board = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Board ${id}`,
  color: 210,
  state: "open",
  error: null,
  isDefault: false,
  createdAt: "2026-12-01T00:00:00.000Z",
  lastUsedAt: null,
  archivedAt: null,
  taskCount: 3,
  folder: "/data",
  path: `/b/${id}/`,
  ...extra,
});

const list = (boards: DesktopBoardList["boards"]): DesktopBoardList => ({ status: "ok", boards, error: null });

describe("board pages", () => {
  it("opens a server's default board at its start page and the others under /b/<id>/", () => {
    expect(boardPageUrl("https://cortex.example.com", null)).toBe("https://cortex.example.com/");
    expect(boardPageUrl("https://cortex.example.com", "k3f9x2ab")).toBe("https://cortex.example.com/b/k3f9x2ab/");
  });

  it("knows a page of Cortex's from everything else", () => {
    const cortex = "https://cortex.example.com";
    for (const path of ["/?task=12", "/b/k3f9x2ab/settings", "/b/my-work/"]) {
      expect(isCortexPage(`${cortex}${path}`, cortex)).toBe(true);
      expect(isCortexPage(`${cortex}${path}`, null)).toBe(false);
    }
    expect(isCortexPage("https://elsewhere.example.com/b/k3f9x2ab/", cortex)).toBe(false);
    expect(isCortexPage("data:text/html,hi", cortex)).toBe(false);
    expect(isCortexPage("", cortex)).toBe(false);
    // A board server of an older version on this computer.
    expect(isCortexPage("http://127.0.0.1:4319/b/k3f9x2ab/", "http://127.0.0.1:4319")).toBe(true);
    expect(isCortexPage("http://127.0.0.1:4317/", "http://127.0.0.1:4319")).toBe(false);
  });

  it("tells which board a page is by the id in its address, as an older server's pages have it", () => {
    expect(choiceOfUrl("https://cortex.example.com/?task=12", null)).toEqual({ board: null });
    expect(choiceOfUrl("https://cortex.example.com/b/k3f9x2ab/settings", null)).toEqual({ board: "k3f9x2ab" });
  });

  it("doesn't know whose a name in the address is until the page has said, and keeps to that", () => {
    const at = "https://cortex.example.com/b/my-work";
    expect(choiceOfUrl(`${at}/`, null)).toBeNull();
    const said = saidBoard(`${at}/?task=12`, { board: "k3f9x2ab" });
    expect(choiceOfUrl(`${at}/settings/boards`, said)).toEqual({ board: "k3f9x2ab" });
    expect(choiceOfUrl("https://cortex.example.com/b/home/", said)).toBeNull();
    expect(choiceOfUrl("https://cortex.example.com/", said)).toEqual({ board: null });
    // A name that looks like an id is taken for one only until then.
    const personal = "https://cortex.example.com/b/personal/";
    expect(choiceOfUrl(personal, null)).toEqual({ board: "personal" });
    expect(choiceOfUrl(personal, saidBoard(personal, { board: "k3f9x2ab" }))).toEqual({ board: "k3f9x2ab" });
    // Renamed to that while it was open: the page is the same board's still.
    expect(choiceOfUrl(personal, saidBoard(personal, said!))).toEqual({ board: "k3f9x2ab" });
    // Nothing to remember at an address without a board, or from no address.
    expect(saidBoard("https://cortex.example.com/", { board: "k3f9x2ab" })).toBeNull();
    expect(saidBoard("", { board: "k3f9x2ab" })).toBeNull();
  });
});

describe("whether an address is a Cortex", () => {
  it("takes only our server in the cortex role", () => {
    expect(healthVerdict({ ok: true, id: BRAND.id, version: "1.0.0", role: "cortex" })).toBe("cortex");
    expect(healthVerdict({ ok: true, id: BRAND.id, version: "1.0.0" })).toBe("board");
    expect(healthVerdict({ ok: true, id: BRAND.id, version: "1.0.0", role: "runner" })).toBe("runner");
    expect(healthVerdict({ ok: true, id: "someone-else", version: "1.0.0", role: "cortex" })).toBe("other");
    expect(healthVerdict("<html>")).toBe("other");
  });

  it("says why anything else isn't one", () => {
    expect(notACortex("cortex")).toBeNull();
    // r2: the address page says the server, never Cortex, and so does why an address isn't one.
    for (const verdict of ["board", "runner", "other"] as const) {
      expect(notACortex(verdict)).toMatch(/server/);
      expect(notACortex(verdict)).not.toContain("Cortex");
    }
  });
});

describe("the list", () => {
  it("leaves archived boards out but for the one on screen", () => {
    const body = {
      boards: [board("aaaaaaaa", { isDefault: true }), board("bbbbbbbb", { state: "archived" }), board("cccccccc")],
      current: "aaaaaaaa",
      canManage: true,
    };
    expect(listedBoards(body, null)?.map(({ id }) => id)).toEqual(["aaaaaaaa", "cccccccc"]);
    expect(listedBoards(body, "bbbbbbbb")?.find(({ id }) => id === "bbbbbbbb")).toMatchObject({ archived: true });
    expect(listedBoards({ error: "nope" }, null)).toBeNull();
  });

  it("keeps a board that was renamed or archived while shown, and falls back when it is gone", () => {
    const choice = { board: "bbbbbbbb" };
    const listed = listedBoards(
      {
        boards: [board("aaaaaaaa", { isDefault: true }), board("bbbbbbbb", { name: "Renamed", state: "archived" })],
        current: "aaaaaaaa",
        canManage: true,
      },
      "bbbbbbbb",
    )!;
    expect(resolveChoice(choice, list(listed))).toEqual(choice);
    expect(shownName(choice, list(listed))).toBe("Renamed");
    // Deleted meanwhile.
    expect(resolveChoice(choice, list(listed.slice(0, 1)))).toEqual({ board: null });
    // A list that couldn't be read says nothing of it.
    expect(resolveChoice(choice, { ...list([]), status: "unreachable" })).toEqual(choice);
    // The default board is Cortex's start page.
    expect(resolveChoice({ board: "aaaaaaaa" }, list(listed))).toEqual({ board: null });
  });

  it("marks the board on screen, a null choice being the default", () => {
    const [first, second] = listedBoards(
      { boards: [board("aaaaaaaa", { isDefault: true }), board("bbbbbbbb")], current: "aaaaaaaa", canManage: true },
      null,
    )!;
    expect(isShown({ board: null }, first!)).toBe(true);
    expect(isShown({ board: "bbbbbbbb" }, second!)).toBe(true);
    expect(isShown({ board: "bbbbbbbb" }, first!)).toBe(false);
  });

  it("says why the list has nothing", () => {
    expect(listNote(list([]))).toBe("No boards");
    expect(listNote({ ...list([]), status: "signed-out" })).toBe("Not signed in");
    expect(listNote({ ...list([]), status: "unreachable" })).toBe("Can't be reached");
  });
});

describe("messages over the bridge", () => {
  const cortexShown = { origin: "https://cortex.example.com", appPage: false };
  it("are taken from the top frame of the board on screen only", () => {
    expect(fromBoardOnScreen({ url: "https://cortex.example.com/b/k3f9x2ab/", topFrame: true }, cortexShown)).toBe(
      true,
    );
    // This computer's page, once Cortex is on screen; a frame inside the board; the app's own page.
    expect(fromBoardOnScreen({ url: "http://127.0.0.1:4317/", topFrame: true }, cortexShown)).toBe(false);
    expect(fromBoardOnScreen({ url: "https://cortex.example.com/", topFrame: false }, cortexShown)).toBe(false);
    expect(fromBoardOnScreen({ url: "about:srcdoc", topFrame: false }, cortexShown)).toBe(false);
    expect(
      fromBoardOnScreen({ url: "https://cortex.example.com/", topFrame: true }, { ...cortexShown, appPage: true }),
    ).toBe(false);
    expect(fromBoardOnScreen({ url: "data:text/html,x", topFrame: true }, cortexShown)).toBe(false);
    expect(fromBoardOnScreen({ url: null, topFrame: true }, cortexShown)).toBe(false);
    // A look-alike host.
    expect(fromBoardOnScreen({ url: "https://cortex.example.com.evil.example/", topFrame: true }, cortexShown)).toBe(
      false,
    );
  });
});

describe("Cortex's sign-in pages in the window", () => {
  const cortex = "https://cortex.example.com";
  it("are replaced by the app's own, which signs in through the browser", () => {
    expect(cortexAuthPage(`${cortex}/auth?returnTo=%2F`, cortex, false)).toBe("sign-in");
    expect(cortexAuthPage(`${cortex}/auth/sign-in`, cortex, false)).toBe("sign-in");
    // A board was open: its session ended.
    expect(cortexAuthPage(`${cortex}/auth?returnTo=%2F`, cortex, true)).toBe("signed-out");
    expect(cortexAuthPage(`${cortex}/auth/signed-out`, cortex, false)).toBe("signed-out");
  });

  it("let the sign-out through, and leave every other page alone", () => {
    expect(cortexAuthPage(`${cortex}/auth/sign-out`, cortex, true)).toBeNull();
    expect(cortexAuthPage(`${cortex}/authors`, cortex, true)).toBeNull();
    expect(cortexAuthPage(`${cortex}/b/k3f9x2ab/`, cortex, true)).toBeNull();
    expect(cortexAuthPage("http://127.0.0.1:4317/auth", cortex, true)).toBeNull();
    expect(cortexAuthPage(`${cortex}/auth`, null, true)).toBeNull();
  });
});
