import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { hideWindow, keepWindow } from "./hideWindow.ts";

function windowIn(fullScreen: boolean) {
  const did: string[] = [];
  const events = new EventEmitter();
  const state = { fullScreen, destroyed: false };
  return {
    did,
    state,
    left: () => {
      state.fullScreen = false;
      events.emit("leave-full-screen");
    },
    hide: () => void did.push("hide"),
    isDestroyed: () => state.destroyed,
    isFullScreen: () => state.fullScreen,
    setFullScreen: (on: boolean) => void did.push(`full screen ${on ? "on" : "off"}`),
    once: (event: string, listener: () => void) => events.once(event, listener),
  };
}

describe("hiding the window", () => {
  it("leaves full screen first on a Mac, and hides once it has", () => {
    const window = windowIn(true);
    hideWindow(window, "darwin");
    expect(window.did).toEqual(["full screen off"]);
    window.left();
    expect(window.did).toEqual(["full screen off", "hide"]);
    // Only that once: leaving full screen later doesn't hide it.
    window.left();
    expect(window.did).toHaveLength(2);
  });

  it("stays when it is opened again before it has left full screen", () => {
    const window = windowIn(true);
    hideWindow(window, "darwin");
    keepWindow(window);
    window.left();
    expect(window.did).toEqual(["full screen off"]);
  });

  it("leaves alone a window that was destroyed meanwhile", () => {
    const window = windowIn(true);
    hideWindow(window, "darwin");
    window.state.destroyed = true;
    window.left();
    expect(window.did).toEqual(["full screen off"]);
  });

  it.each([
    ["darwin", false],
    ["linux", true],
    ["win32", true],
  ] as const)("hides at once on %s with full screen %s", (platform, fullScreen) => {
    const window = windowIn(fullScreen);
    hideWindow(window, platform);
    expect(window.did).toEqual(["hide"]);
  });
});
