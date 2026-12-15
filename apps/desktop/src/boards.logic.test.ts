import { BRAND, type DesktopBoardGroup } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  boardPageUrl,
  choiceOfUrl,
  originFor,
  cortexAuthPage,
  fromBoardOnScreen,
  groupNote,
  healthVerdict,
  mcpAddress,
  isShown,
  listedBoards,
  notACortex,
  resolveChoice,
  shownName,
} from "./boards.logic.ts";

const origins = { local: "http://127.0.0.1:4317", cortex: "https://cortex.example.com" };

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

const group = (boards: DesktopBoardGroup["boards"], server: "local" | "cortex" = "cortex"): DesktopBoardGroup => ({
  server,
  status: "ok",
  boards,
  error: null,
});

describe("board pages", () => {
  it("opens a server's default board at its start page and the others under /b/<id>/", () => {
    expect(boardPageUrl("https://cortex.example.com", null)).toBe("https://cortex.example.com/");
    expect(boardPageUrl("https://cortex.example.com", "k3f9x2ab")).toBe("https://cortex.example.com/b/k3f9x2ab/");
  });

  it("tells which board a page of the window is", () => {
    expect(choiceOfUrl("http://127.0.0.1:4317/?task=12", origins)).toEqual({ server: "local", board: null });
    expect(choiceOfUrl("https://cortex.example.com/b/k3f9x2ab/settings", origins)).toEqual({
      server: "cortex",
      board: "k3f9x2ab",
    });
    expect(choiceOfUrl("https://elsewhere.example.com/b/k3f9x2ab/", origins)).toBeNull();
    expect(choiceOfUrl("data:text/html,hi", origins)).toBeNull();
    expect(choiceOfUrl("https://cortex.example.com/", { ...origins, cortex: null })).toBeNull();
  });

  it("has only Cortex's once a Cortex was chosen, even when it is on this computer", () => {
    const one = { local: null, cortex: "http://127.0.0.1:4319" };
    expect(choiceOfUrl("http://127.0.0.1:4319/b/k3f9x2ab/", one)).toEqual({ server: "cortex", board: "k3f9x2ab" });
    expect(choiceOfUrl("http://127.0.0.1:4317/", one)).toBeNull();
    expect(originFor("local", one)).toBeNull();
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
    for (const verdict of ["board", "runner", "other"] as const) expect(notACortex(verdict)).toMatch(/Cortex/);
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
    const choice = { server: "cortex" as const, board: "bbbbbbbb" };
    const listed = listedBoards(
      {
        boards: [board("aaaaaaaa", { isDefault: true }), board("bbbbbbbb", { name: "Renamed", state: "archived" })],
        current: "aaaaaaaa",
        canManage: true,
      },
      "bbbbbbbb",
    )!;
    expect(resolveChoice(choice, group(listed))).toEqual(choice);
    expect(shownName(choice, [group(listed)])).toBe("Renamed");
    // Deleted meanwhile.
    expect(resolveChoice(choice, group(listed.slice(0, 1)))).toEqual({ server: "cortex", board: null });
    // A server that couldn't be read says nothing of it.
    expect(resolveChoice(choice, { ...group([]), status: "unreachable" })).toEqual(choice);
    // The default board is its server's start page.
    expect(resolveChoice({ server: "cortex", board: "aaaaaaaa" }, group(listed))).toEqual({
      server: "cortex",
      board: null,
    });
  });

  it("marks the board on screen, a null choice being the default", () => {
    const [first, second] = listedBoards(
      { boards: [board("aaaaaaaa", { isDefault: true }), board("bbbbbbbb")], current: "aaaaaaaa", canManage: true },
      null,
    )!;
    expect(isShown({ server: "local", board: null }, "local", first!)).toBe(true);
    expect(isShown({ server: "local", board: null }, "cortex", first!)).toBe(false);
    expect(isShown({ server: "local", board: "bbbbbbbb" }, "local", second!)).toBe(true);
    expect(isShown({ server: "local", board: "bbbbbbbb" }, "local", first!)).toBe(false);
  });

  it("says why a group lists nothing", () => {
    expect(groupNote(group([]))).toBe("No boards");
    expect(groupNote({ ...group([]), status: "signed-out" })).toBe("Not signed in");
    expect(groupNote({ ...group([]), status: "unreachable" })).toBe("Can't be reached");
    expect(groupNote({ ...group([]), status: "stopped" })).toBe("Server not running");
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

describe("Copy MCP URL", () => {
  const servers = { localApi: "http://127.0.0.1:4317", token: "s3cret", cortex: "https://cortex.example.com" };
  it("gives the address of the server whose board is on screen", () => {
    expect(mcpAddress("local", servers)).toBe("http://127.0.0.1:4317/mcp?token=s3cret");
    expect(mcpAddress("local", { ...servers, token: null })).toBe("http://127.0.0.1:4317/mcp");
    expect(mcpAddress("cortex", servers)).toBe("https://cortex.example.com/mcp");
  });

  it("never puts this computer's token on Cortex's, and has none for a server that isn't there", () => {
    expect(mcpAddress("cortex", servers)).not.toContain("s3cret");
    expect(mcpAddress("local", { ...servers, localApi: null })).toBeNull();
    expect(mcpAddress("cortex", { ...servers, cortex: null })).toBeNull();
  });
});
