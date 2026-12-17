import type { DesktopBoards, DesktopBridge } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { boardsBridgeOf, choiceOf, choiceValue, listProblem, pickerOptions, shownValue } from "./desktopBoards.logic";

const boards: DesktopBoards = {
  shown: { board: "bbbbbbbb" },
  cortexUrl: "https://cortex.example.com",
  list: {
    status: "ok",
    error: null,
    boards: [
      { id: "cccccccc", name: "Work", color: 150, archived: false, isDefault: true },
      { id: "bbbbbbbb", name: "Old", color: 25, archived: true, isDefault: false },
    ],
  },
  signIn: { status: "idle", error: null },
};

describe("the board picker", () => {
  it("lists Cortex's boards, the default board as its start page", () => {
    expect(pickerOptions(boards)).toEqual([
      { value: "default", label: "Work" },
      { value: "bbbbbbbb", label: "Old (archived)" },
    ]);
  });

  it("marks the board on screen, also when it was asked for by its id", () => {
    expect(shownValue(boards)).toBe("bbbbbbbb");
    expect(shownValue({ ...boards, shown: { board: "cccccccc" } })).toBe("default");
    expect(shownValue({ ...boards, shown: { board: null } })).toBe("default");
  });

  it("reads a value back", () => {
    expect(choiceOf(choiceValue({ board: null }))).toEqual({ board: null });
    expect(choiceOf(choiceValue({ board: "bbbbbbbb" }))).toEqual({ board: "bbbbbbbb" });
  });

  it("says why the list has nothing to pick", () => {
    const signedOut = { ...boards.list, status: "signed-out" as const, boards: [] };
    expect(pickerOptions({ ...boards, list: signedOut })).toEqual([]);
    expect(listProblem(signedOut)).toMatch(/isn't signed in/);
    expect(listProblem({ ...signedOut, status: "unreachable", error: "timed out" })).toBe(
      "Cortex can't be reached: timed out",
    );
    expect(listProblem({ ...signedOut, status: "unreachable" })).toBe("Cortex can't be reached.");
    expect(listProblem({ ...signedOut, status: "not-set" })).toBeNull();
    expect(listProblem(boards.list)).toBeNull();
  });
});

describe("a shell of another version", () => {
  const older: DesktopBridge = {
    setTheme: () => {},
    notify: () => {},
    setBadge: () => {},
    onNotificationClick: () => () => {},
  };
  it("from before Cortex has no board methods, and the page shows no rows for them", () => {
    expect(boardsBridgeOf(older)).toBeNull();
    expect(boardsBridgeOf(null)).toBeNull();
    expect(boardsBridgeOf({ ...older, getBoards: async () => boards })).toBeNull();
  });

  it("with all of them is used", () => {
    const newer: DesktopBridge = {
      ...older,
      getBoards: async () => boards,
      onBoards: () => () => {},
      showBoard: () => {},
      signInToCortex: () => {},
      cancelCortexSignIn: () => {},
    };
    expect(boardsBridgeOf(newer)).toBe(newer);
  });
});
