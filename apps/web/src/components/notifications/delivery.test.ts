import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { storageKey, type BoardList, type DesktopNotification, type ListedBoard } from "@repo/contracts";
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
  vi.stubGlobal("window", {
    isSecureContext: true,
    focus: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  });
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

/** A browser's tabs in the background, all at `/b/personal/`, which Vite served without saying which board that is. */
function browser() {
  const asked: string[] = [];
  const shown: string[] = [];
  const queues = new Map<string, Array<() => Promise<void>>>();
  /** Gives the lock to one request after another, for as long as each keeps it. */
  const grant = async (queue: Array<() => Promise<void>>) => {
    while (queue[0]) {
      await queue[0]();
      queue.shift();
    }
  };
  const locks = {
    request: (name: string, { signal }: { signal: AbortSignal }, run: () => Promise<void>) => {
      asked.push(name);
      const queue = queues.get(name) ?? [];
      queues.set(name, queue);
      return new Promise<void>((resolve, reject) => {
        let granted = false;
        const wait = async () => {
          granted = true;
          await run();
          resolve();
        };
        signal.addEventListener("abort", () => {
          if (granted) return;
          queue.splice(queue.indexOf(wait), 1);
          reject(new DOMException("Aborted", "AbortError"));
        });
        if (queue.push(wait) === 1) void grant(queue);
      });
    },
  };
  class Channel {
    constructor(name: string) {
      asked.push(name);
    }
    postMessage() {}
    addEventListener() {}
    close() {}
  }
  const board = { id: "k3f9x2ab", name: "Personal", path: "/b/personal/" } as ListedBoard;
  const list: BoardList = { boards: [board], current: "mainmain", canManage: true };
  return {
    asked,
    shown,
    open: async () => {
      vi.resetModules();
      vi.stubGlobal("location", { pathname: "/b/personal/", search: "", hash: "" });
      vi.stubGlobal("navigator", { locks });
      vi.stubGlobal("BroadcastChannel", Channel);
      const tab = await page((title) => shown.push(title));
      const address = await import("~/lib/boardAddress");
      return { ...tab, found: () => address.pinBoard(list) };
    },
  };
}
const settled = () => new Promise((resolve) => setTimeout(resolve));

it("agrees with the board's other tabs by its id alone, once the page knows it", async () => {
  const { asked, shown, open } = browser();
  const tabs = [await open(), await open()];
  for (const tab of tabs) tab.startTabCoordination();
  for (const tab of tabs) tab.deliverNotification(ask);
  expect([asked, shown]).toEqual([[], []]);

  for (const tab of tabs) tab.found();
  await settled();
  const named = ["notification-tabs", "notification-tab-lock"].map((key) => storageKey(`${key}:k3f9x2ab`));
  expect(asked).toEqual([...named, ...named]);
  for (const tab of tabs) tab.deliverNotification(ask);
  expect(shown).toEqual([ask.title]);
});

it("takes no part once stopped, before it knows its board or while another tab delivers", async () => {
  const { asked, shown, open } = browser();
  const early = await open();
  early.startTabCoordination()();
  early.found();
  expect(asked).toEqual([]);

  const tabs = [await open(), await open(), await open()];
  const stops = tabs.map((tab) => {
    tab.found();
    return tab.startTabCoordination();
  });
  stops[1]!();
  stops[0]!();
  await settled();
  // The one still there has the lock, rather than the one that stopped while it waited.
  tabs[1]!.deliverNotification(ask);
  expect(shown).toEqual([]);
  tabs[2]!.deliverNotification(ask);
  expect(shown).toEqual([ask.title]);
});
