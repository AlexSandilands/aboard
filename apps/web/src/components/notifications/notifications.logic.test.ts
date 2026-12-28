import type { InboxNotification, ManageAsk, NotificationList, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  approvedRows,
  askPopup,
  deliveryTarget,
  filterByGroup,
  isDeliveringTab,
  popupsView,
  groupsPresent,
  newAsks,
  notificationTarget,
  poppedUp,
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

describe("opening one", () => {
  it("leads to its task, else to what it is about", () => {
    const target = (kind: InboxNotification["kind"], taskId: string | null = null) =>
      notificationTarget({ kind, taskId });
    expect(target("sail_failed", "t1")).toEqual({ open: "task", taskId: "t1" });
    expect(target("start_request")).toEqual({ open: "start_tasks" });
    expect(target("yes_passed_on")).toEqual({ open: "settings", target: "server.fleet" });
    expect(target("automation_draft")).toEqual({ open: "settings", target: "sail.automations.needs-you" });
    expect(target("backup_notice")).toEqual({ open: "settings", target: "backups" });
    expect(target("sail_failed")).toBeNull();
  });

  it("lists every task of a yes to many, each with how to stop it as it is now", () => {
    const tasks = Array.from({ length: 50 }, (_, i) => ({
      id: `t${i + 1}`,
      label: `#${i + 1}`,
      title: `Task ${i + 1} ${"with a long title ".repeat(8)}`,
    }));
    const target = notificationTarget({ kind: "yes_passed_on", taskId: null, tasks });
    expect(target).toEqual({ open: "approved_tasks", tasks });
    const on = (number: number, over: Partial<TaskSummary>) =>
      ({ id: `t${number}`, number, title: `Now ${number}`, kind: "task", archivedAt: null, ...over }) as TaskSummary;
    const rows = approvedRows(tasks, [
      on(1, { status: "planned" }),
      on(2, { status: "review", autoMerge: true }),
      on(3, { status: "done" }),
    ]);
    expect(rows.map((row) => row.label)).toEqual(tasks.map((task) => task.label));
    expect(rows[0]).toMatchObject({
      id: "t1",
      title: "Now 1",
      advice: expect.stringContaining("turn Sail off for it"),
    });
    expect(rows[1]!.advice).toBe(
      "To stop it, turn Sail off for it, move it back to Backlog so Sail leaves its pull request alone, and stop its thread or session.",
    );
    expect(rows[2]!.advice).toBe("It is finished or archived.");
    expect(rows[49]).toMatchObject({ title: tasks[49]!.title, advice: "It isn't on this board any more." });
  });

  it("from its pop-up works for one the cached inbox doesn't hold, by the answer to marking it read", async () => {
    const asked = note("old", { kind: "start_request", taskId: null });
    const others = Array.from({ length: 100 }, (_, i) => note(`n${i}`));
    expect(await poppedUp("old", undefined, Promise.resolve(asked))).toBe(asked);
    expect(await poppedUp("old", others, Promise.resolve(asked))).toBe(asked);
    const offline = () => Promise.reject(new Error("offline"));
    expect(await poppedUp("old", [asked], offline())).toBe(asked);
    expect(await poppedUp("old", others, offline())).toBeNull();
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
    popups: true,
  };

  it("shows nothing with this device's switch off", () => {
    expect(deliveryTarget({ ...base, popups: false })).toBeNull();
    expect(deliveryTarget({ ...base, desktop: true, popups: false })).toBeNull();
  });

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

describe("popupsView", () => {
  const view = (permission: DeliveryContext["permission"], popups = true, desktop = false) =>
    popupsView({ desktop, permission, popups });

  it("follows the switch once the browser allows them", () => {
    expect(view("granted")).toMatchObject({ on: true, disabled: false, asks: false, note: null });
    expect(view("granted", false)).toMatchObject({ on: false, disabled: false });
  });

  it("shows off and asks the browser when it was never asked", () => {
    expect(view("default")).toMatchObject({ on: false, disabled: false, asks: true });
  });

  it("can't be switched on where the browser won't show them, and says why", () => {
    for (const permission of ["denied", "insecure", "unsupported"] as const) {
      expect(view(permission)).toMatchObject({ on: false, disabled: true, note: expect.any(String) });
    }
  });

  it("doesn't depend on the browser in the desktop app", () => {
    expect(view("denied", true, true)).toMatchObject({ on: true, disabled: false, note: null });
    expect(view("default", false, true)).toMatchObject({ on: false, asks: false });
  });
});
