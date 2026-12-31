import type { DesktopWhatsNew } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createWhatsNewStore } from "./whatsNewStore";

const ON: DesktopWhatsNew = { currentVersion: "1.4.0", since: null, showReleaseNotes: true };

function setup(getWhatsNew: () => Promise<DesktopWhatsNew> = async () => ON) {
  const listeners: Array<(value: DesktopWhatsNew) => void> = [];
  const store = createWhatsNewStore();
  const bridge = {
    getWhatsNew,
    onWhatsNew: (listener: (value: DesktopWhatsNew) => void) => {
      listeners.push(listener);
      return () => {};
    },
  };
  return {
    listeners,
    store,
    connect: () => store.connect(bridge),
    shows: () => store.useWhatsNew.getState().whatsNew?.showReleaseNotes,
    say: (value: unknown) => {
      for (const listener of listeners) listener(value as DesktopWhatsNew);
    },
  };
}

describe("what the desktop app says of its release notes", () => {
  it("follows a change made outside the page", async () => {
    const { connect, shows, say, store } = setup();
    await connect();
    expect(shows()).toBe(true);
    say({ ...ON, showReleaseNotes: false });
    expect(shows()).toBe(false);
    store.show(true);
    expect(shows()).toBe(true);
  });

  it("leaves it as it is for something it can't read", async () => {
    const { connect, shows, say } = setup();
    await connect();
    for (const value of [null, "off", { showReleaseNotes: false }]) say(value);
    expect(shows()).toBe(true);
  });

  it("listens once, whoever asks and however often the first question fails", async () => {
    let asked = 0;
    const { connect, shows, listeners } = setup(async () => {
      if (++asked === 1) throw new Error("not yet");
      return ON;
    });
    await Promise.all([connect(), connect()]);
    expect(shows()).toBeUndefined();
    await connect();
    await connect();
    expect([shows(), asked, listeners.length]).toEqual([true, 2, 1]);
  });
});
