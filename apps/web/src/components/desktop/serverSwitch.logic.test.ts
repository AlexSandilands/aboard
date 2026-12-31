import type { DesktopBridge } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { backHereHint, followAddress, serverSwitchBridgeOf } from "./serverSwitch.logic";

const NEW = "https://board.example.com";
const all = { canChoose: true, canFollow: true };

const gone = (to: string, state: "moving" | "moved" = "moved") => ({ state, to, at: "2026-12-29T00:00:00.000Z" });

describe("where the pages offer to switch the app to", () => {
  it("is where the whole server went, the open board with it", () => {
    expect(followAddress({ serverMovedTo: NEW }, gone(NEW), all)).toBe(NEW);
  });

  it("is nowhere while the move isn't finished, when one board moved alone, and from an older server", () => {
    expect(followAddress({ serverMovedTo: null }, gone(NEW), all)).toBeNull();
    expect(followAddress({}, gone(NEW), all)).toBeNull();
    expect(followAddress(undefined, gone(NEW), all)).toBeNull();
    expect(followAddress({ serverMovedTo: NEW }, gone(NEW, "moving"), all)).toBeNull();
    expect(followAddress({ serverMovedTo: NEW }, null, all)).toBeNull();
  });

  it("is nowhere for a board that moved by itself before the server went somewhere else", () => {
    for (const to of ["https://other.example.com", "https://other.example.com/b/abc/", `${NEW}/b/abc/`, "studio-mac"]) {
      expect(followAddress({ serverMovedTo: NEW }, gone(to), all)).toBeNull();
    }
  });

  it("is nowhere for an address the app wouldn't take", () => {
    for (const to of ["studio-mac.local/b/abc", "http://board.example.com"]) {
      expect(followAddress({ serverMovedTo: to }, gone(to), all)).toBeNull();
    }
  });

  it("is nowhere for a server moved back to a computer's own address, on that computer or another: the page says how", () => {
    const own = "http://127.0.0.1:4319";
    expect(followAddress({ serverMovedTo: own }, gone(own), all)).toBeNull();
    // By the tray: a device that may not manage the server has no Change… in Settings.
    expect(backHereHint(gone(own), all)).toMatch(
      /Where the server runs… in the tray menu \(the menu bar on a Mac\), then This computer/,
    );
    expect(backHereHint(gone(own), all)).not.toMatch(/Settings|Change…/);
    // Not in a browser, nor for any other move.
    expect(backHereHint(gone(own), null)).toBeNull();
    expect(backHereHint(gone(own, "moving"), all)).toBeNull();
    expect(backHereHint(gone(NEW), all)).toBeNull();
    expect(backHereHint(null, all)).toBeNull();
  });

  it("is nowhere in a browser, an older app, a development shell, and an app that runs the server", () => {
    for (const choice of [null, { canChoose: false, canFollow: false }, { canChoose: true, canFollow: false }]) {
      expect(followAddress({ serverMovedTo: NEW }, gone(NEW), choice)).toBeNull();
    }
  });
});

it("finds the app's methods only when it has all three", () => {
  const methods = { getServerChoice: () => {}, chooseServer: () => {}, followMovedServer: () => {} };
  const older = { getServerChoice: methods.getServerChoice } as unknown as DesktopBridge;
  expect(serverSwitchBridgeOf(null)).toBeNull();
  expect(serverSwitchBridgeOf(older)).toBeNull();
  expect(serverSwitchBridgeOf(methods as unknown as DesktopBridge)).toBe(methods);
});
