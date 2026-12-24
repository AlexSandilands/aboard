import type { InboxNotification, ManageAsk, NotificationList } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  askPopup,
  deliveryTarget,
  filterByGroup,
  isDeliveringTab,
  groupsPresent,
  newAsks,
  reduceTabs,
  withCreated,
  type DeliveryContext,
} from "./notifications.logic";

const note = (id: string, patch: Partial<InboxNotification> = {}): InboxNotification => ({
  id,
  kind: "review_finished",
  taskId: "t1",
  title: id,
  body: "",
  createdAt: "2026-10-01T10:00:00.000Z",
  readAt: null,
  ...patch,
});

describe("the cached inbox", () => {
  const list: NotificationList = { items: [note("b"), note("a")], unread: 2 };

  it("puts a new notification on top and takes the server's count", () => {
    expect(withCreated(list, note("c"), 3)).toEqual({ items: [note("c"), note("b"), note("a")], unread: 3 });
  });

  it("doesn't list a notification twice when its event arrives after a refetch", () => {
    expect(withCreated(list, note("b"), 2).items).toHaveLength(2);
  });

  it("keeps the newest hundred", () => {
    const full: NotificationList = { items: Array.from({ length: 100 }, (_, i) => note(`n${i}`)), unread: 100 };
    const next = withCreated(full, note("new"), 101);
    expect(next.items).toHaveLength(100);
    expect(next.items[0]!.id).toBe("new");
    expect(next.unread).toBe(101);
  });
});

describe("filtering", () => {
  const items = [
    note("a", { kind: "thread_waiting" }),
    note("b"),
    note("c", { kind: "agent_request" }),
    note("d", { kind: "pr_checks_failing" }),
  ];

  it("narrows to one group, or shows all", () => {
    expect(filterByGroup(items, "agents").map((n) => n.id)).toEqual(["a", "c"]);
    expect(filterByGroup(items, null)).toHaveLength(4);
    expect(filterByGroup(items, "sail")).toEqual([]);
  });

  it("lists the groups that are there, in the chips' order", () => {
    expect(groupsPresent(items)).toEqual(["agents", "prs", "reviews"]);
  });
});

describe("deliveryTarget", () => {
  const base: DeliveryContext = {
    desktop: false,
    focused: false,
    deliveringTab: true,
    permission: "granted",
  };

  it("pops up in the desktop app whatever the browser permission", () => {
    expect(deliveryTarget({ ...base, desktop: true, permission: "default" })).toBe("desktop");
    expect(deliveryTarget({ ...base, desktop: true, deliveringTab: false })).toBe("desktop");
  });

  it("uses the Notification API in one permitted tab", () => {
    expect(deliveryTarget(base)).toBe("browser");
    expect(deliveryTarget({ ...base, deliveringTab: false })).toBeNull();
    expect(deliveryTarget({ ...base, permission: "default" })).toBeNull();
    expect(deliveryTarget({ ...base, permission: "denied" })).toBeNull();
    expect(deliveryTarget({ ...base, permission: "unsupported" })).toBeNull();
  });

  it("stays quiet when the user is looking", () => {
    expect(deliveryTarget({ ...base, focused: true })).toBeNull();
    expect(deliveryTarget({ ...base, desktop: true, focused: true })).toBeNull();
  });
});

describe("the delivering tab", () => {
  it("is the one used last", () => {
    let state = { current: null as string | null };
    state = reduceTabs(state, { type: "focus", tab: "a" });
    state = reduceTabs(state, { type: "focus", tab: "b" });
    expect(isDeliveringTab(state, "b", false)).toBe(true);
    expect(isDeliveringTab(state, "a", true)).toBe(false);
  });

  it("falls to the lock holder while no tab has been used", () => {
    const state = { current: null };
    expect(isDeliveringTab(state, "a", true)).toBe(true);
    expect(isDeliveringTab(state, "b", false)).toBe(false);
  });

  it("takes an answer to hello only when it knows of no one", () => {
    expect(reduceTabs({ current: null }, { type: "current", tab: "a" })).toEqual({ current: "a" });
    expect(reduceTabs({ current: "b" }, { type: "current", tab: "a" })).toEqual({ current: "b" });
    expect(reduceTabs({ current: "b" }, { type: "hello", tab: "a" })).toEqual({ current: "b" });
  });

  it("lets go when the delivering tab closes", () => {
    expect(reduceTabs({ current: "a" }, { type: "bye", tab: "a" })).toEqual({ current: null });
    expect(reduceTabs({ current: "a" }, { type: "bye", tab: "b" })).toEqual({ current: "a" });
  });
});

describe("devices that ask to manage Cortex", () => {
  const ask = (id: string, askedAt = "2026-12-15T12:00:00.000Z"): ManageAsk => ({
    id,
    name: "Safari on iPhone",
    signedInAt: "2026-12-15T11:59:00.000Z",
    askedAt,
  });

  it("pop up once each, and not for the ones already waiting when the page opened", () => {
    const opened = newAsks(null, [ask("a")]);
    expect(opened.fresh).toEqual([]);
    const next = newAsks(opened.known, [ask("a"), ask("b")]);
    expect(next.fresh.map((a) => a.id)).toEqual(["b"]);
    expect(newAsks(next.known, [ask("a"), ask("b")]).fresh).toEqual([]);
  });

  it("pop up again when a device asks again after Not now", () => {
    const asked = newAsks(new Set(), [ask("a")]);
    const answered = newAsks(asked.known, []);
    expect(newAsks(answered.known, [ask("a", "2026-12-15T13:00:00.000Z")]).fresh).toHaveLength(1);
  });

  it("say which device it is, and open where it is answered", () => {
    expect(askPopup(ask("a"))).toMatchObject({
      title: "Safari on iPhone asks to manage Cortex",
      settingsTarget: "server.devices",
      taskId: null,
    });
  });
});
