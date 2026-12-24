import type { DesktopBoards, DesktopBridge } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { boardsBridgeOf } from "./desktopBoards.logic";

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

describe("a shell of another version", () => {
  const older: DesktopBridge = {
    setTheme: () => {},
    notify: () => {},
    setBadge: () => {},
    onNotificationClick: () => () => {},
  };
  it("from before Cortex has no board methods, and the page shows no row for it", () => {
    expect(boardsBridgeOf(older)).toBeNull();
    expect(boardsBridgeOf(null)).toBeNull();
    expect(boardsBridgeOf({ ...older, getBoards: async () => boards })).toBeNull();
  });

  it("with all of them is used", () => {
    const newer: DesktopBridge = {
      ...older,
      getBoards: async () => boards,
      onBoards: () => () => {},
      signInToCortex: () => {},
      cancelCortexSignIn: () => {},
    };
    expect(boardsBridgeOf(newer)).toBe(newer);
  });
});
