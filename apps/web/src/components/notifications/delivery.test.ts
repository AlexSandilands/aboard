import type { DesktopNotification } from "@repo/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pinBoard } from "~/lib/boardAddress";

pinBoard({ boards: [], current: "main" });

const ask: DesktopNotification = {
  id: "manage-ask d1",
  title: "Phone asks to manage Cortex",
  body: "Only allow it if this is you.",
  taskId: null,
  settingsTarget: "server.devices",
};

/** A page in the background, in a browser that has allowed pop-ups, with a module that hasn't tried one yet. */
async function page(construct: (title: string) => void) {
  const click: { run?: () => void } = {};
  class FakeNotification {
    static permission = "granted";
    constructor(title: string) {
      construct(title);
    }
    addEventListener(_: string, run: () => void) {
      click.run = run;
    }
    close() {}
  }
  vi.stubGlobal("window", { isSecureContext: true, focus: () => {} });
  vi.stubGlobal("document", { hasFocus: () => false, querySelector: () => null });
  vi.stubGlobal("Notification", FakeNotification);
  return { click, ...(await import("./delivery")) };
}

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

it("shows a popup, whose click opens what it is about", async () => {
  const shown: string[] = [];
  const { click, deliverNotification, popupPermission, setNotificationOpener } = await page((t) => shown.push(t));
  const opened = vi.fn<(n: unknown) => void>();
  setNotificationOpener(opened);
  deliverNotification(ask);
  expect(shown).toEqual([ask.title]);
  click.run!();
  expect(opened).toHaveBeenCalledWith({ id: ask.id, taskId: null, settingsTarget: "server.devices" });
  expect(popupPermission()).toBe("granted");
});

// Chrome on Android: the page would else go down with it, the bell that has the ask included.
it("goes on where the permission is granted but a page can't show one, and says it can't from then on", async () => {
  const construct = vi.fn<(title: string) => void>(() => {
    throw new TypeError("Failed to construct 'Notification': Illegal constructor.");
  });
  const { deliverNotification, popupPermission } = await page(construct);
  expect(popupPermission()).toBe("granted");
  expect(() => deliverNotification(ask)).not.toThrow();
  expect(popupPermission()).toBe("unsupported");
  deliverNotification(ask);
  expect(construct).toHaveBeenCalledTimes(1);
});
