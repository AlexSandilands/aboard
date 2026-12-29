import type { DesktopBridge } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { followAddress, serverSwitchBridgeOf } from "./serverSwitch.logic";

const NEW = "https://board.example.com";
const all = { canChoose: true, canFollow: true };

describe("where the pages offer to switch the app to", () => {
  it("is where the whole server went", () => {
    expect(followAddress({ serverMovedTo: NEW }, all)).toBe(NEW);
  });

  it("is nowhere while the move isn't finished, when one board moved alone, and from an older server", () => {
    expect(followAddress({ serverMovedTo: null }, all)).toBeNull();
    expect(followAddress({}, all)).toBeNull();
    expect(followAddress(undefined, all)).toBeNull();
  });

  it("is nowhere for an address the app wouldn't take", () => {
    expect(followAddress({ serverMovedTo: "studio-mac.local/b/abc" }, all)).toBeNull();
    expect(followAddress({ serverMovedTo: "http://board.example.com" }, all)).toBeNull();
  });

  it("is nowhere in a browser, an older app, a development shell, and an app that runs the server", () => {
    expect(followAddress({ serverMovedTo: NEW }, null)).toBeNull();
    expect(followAddress({ serverMovedTo: NEW }, { canChoose: false, canFollow: false })).toBeNull();
    expect(followAddress({ serverMovedTo: NEW }, { canChoose: true, canFollow: false })).toBeNull();
  });
});

it("finds the app's methods only when it has all three", () => {
  const methods = { getServerChoice: () => {}, chooseServer: () => {}, followMovedServer: () => {} };
  const older = { getServerChoice: methods.getServerChoice } as unknown as DesktopBridge;
  expect(serverSwitchBridgeOf(null)).toBeNull();
  expect(serverSwitchBridgeOf(older)).toBeNull();
  expect(serverSwitchBridgeOf(methods as unknown as DesktopBridge)).toBe(methods);
});
