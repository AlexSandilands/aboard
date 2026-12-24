import { describe, expect, it } from "vitest";
import { openServerStore } from "../../boards/store.ts";
import { createTestHarness } from "../../test/harness.ts";
import { BROWSER_SESSION_MS, UNUSED_CREDENTIAL_MS, createDevicesService } from "./devices.ts";

function setup() {
  let now = new Date("2026-01-01T00:00:00.000Z");
  // Not a cloud server, whose harness adds a device of its own.
  const h = createTestHarness({ integrations: { now: () => now } });
  return {
    h,
    devices: h.services.devices,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

describe("device credentials", () => {
  it("are stored hashed and never shown again", () => {
    const { h, devices } = setup();
    const { device, token } = devices.add({ kind: "client", name: "Laptop" });
    const secret = token.split(".")[1]!;
    expect(Buffer.from(secret, "base64url")).toHaveLength(32);
    expect(JSON.stringify(h.db.prepare("SELECT * FROM devices").all())).not.toContain(secret);
    expect(JSON.stringify([device, devices.list(), devices.verify(token)])).not.toContain(secret);
  });

  it("belong to one device each and are revoked by themselves", () => {
    const { devices } = setup();
    const laptop = devices.add({ kind: "client", name: "Laptop" });
    const engine = devices.add({ kind: "runner", name: "Engine" });
    devices.revoke(laptop.device.id);
    expect(devices.verify(laptop.token)).toBeNull();
    expect(devices.active(laptop.device.id)).toBe(false);
    expect(devices.verify(engine.token)).toMatchObject({ id: engine.device.id, kind: "runner" });
    expect(() => devices.revoke(laptop.device.id)).toThrow(/not found/);
  });

  it("end for a browser 90 days after it signed in, however much it was used, and for nothing else in use", () => {
    const { h, devices, advance } = setup();
    const browser = devices.add({ kind: "browser", name: "Firefox" });
    const laptop = devices.add({ kind: "client", name: "Laptop" });
    devices.keep(laptop.device.id);
    // Being used is no reason for a browser to stay signed in longer.
    devices.keep(browser.device.id);
    advance(BROWSER_SESSION_MS - 1);
    expect(devices.verify(browser.token)).not.toBeNull();
    advance(1);
    expect(devices.verify(browser.token)).toBeNull();
    expect(devices.active(browser.device.id)).toBe(false);
    expect(devices.list().map((d) => d.name)).toEqual(["Laptop"]);
    expect(() => devices.rename(browser.device.id, "x")).toThrow(/not found/);
    expect(devices.verify(laptop.token)).not.toBeNull();
    // The next one added clears it away.
    devices.add({ kind: "client", name: "Phone" });
    expect(h.db.prepare("SELECT name FROM devices ORDER BY name").all()).toMatchObject([
      { name: "Laptop" },
      { name: "Phone" },
    ]);
  });

  it.each(["client", "connector", "runner"] as const)("of a new %s end after ten minutes without use", (kind) => {
    const { devices, advance } = setup();
    const { device, token } = devices.add({ kind, name: "new" });
    expect(device.expiresAt).toBe("2026-01-01T00:10:00.000Z");
    advance(UNUSED_CREDENTIAL_MS - 1);
    // Checking it isn't using it: a machine can still be refused after this.
    expect(devices.verify(token)).not.toBeNull();
    advance(1);
    expect(devices.verify(token)).toBeNull();
    expect(devices.active(device.id)).toBe(false);
    expect(devices.list()).toEqual([]);
  });

  it("last until they are revoked once they are in use", () => {
    const { devices, advance } = setup();
    const { device, token } = devices.add({ kind: "client", name: "Laptop" });
    advance(UNUSED_CREDENTIAL_MS - 1);
    devices.keep(device.id);
    advance(BROWSER_SESSION_MS * 10);
    expect(devices.verify(token)).toMatchObject({ expiresAt: null });
    devices.revoke(device.id);
    expect(devices.verify(token)).toBeNull();
    // One revoked in the meantime stays revoked.
    devices.keep(device.id);
    expect(devices.list()).toEqual([]);
  });

  it("from before there was a limit keep working, used or not", () => {
    const { h, devices, advance } = setup();
    const { token } = devices.add({ kind: "client", name: "Old" });
    h.db.prepare("UPDATE devices SET expires_at = NULL").run();
    advance(BROWSER_SESSION_MS * 10);
    // The harness's own credential for its requests is listed too.
    expect(devices.list().filter((d) => d.name !== "tests")).toMatchObject([
      { name: "Old", lastUsedAt: null, expiresAt: null },
    ]);
    expect(devices.verify(token)).not.toBeNull();
  });

  it("note when they were last used, at most once a minute", () => {
    const { devices, advance } = setup();
    const { device, token } = devices.add({ kind: "client", name: "Laptop" });
    const lastUsed = () => devices.list().find((d) => d.id === device.id)!.lastUsedAt;
    expect(lastUsed()).toBeNull();
    devices.verify(token);
    expect(lastUsed()).toBe("2026-01-01T00:00:00.000Z");
    advance(30_000);
    devices.verify(token);
    expect(lastUsed()).toBe("2026-01-01T00:00:00.000Z");
    advance(31_000);
    devices.verify(token);
    expect(lastUsed()).toBe("2026-01-01T00:01:01.000Z");
  });
});

describe("can manage Cortex", () => {
  const names = (devices: ReturnType<typeof setup>["devices"]) =>
    devices
      .list()
      .filter((d) => d.canManage)
      .map((d) => d.name);

  it("goes to the first browser to sign in, and to no other by itself", () => {
    const { devices } = setup();
    for (const kind of ["client", "connector", "runner"] as const) {
      expect(devices.add({ kind, name: kind, canManage: true }).device.canManage).toBe(false);
    }
    expect(devices.managed()).toBe(false);
    devices.add({ kind: "browser", name: "first" });
    devices.add({ kind: "browser", name: "second" });
    expect(names(devices)).toEqual(["first"]);
    expect(devices.managed()).toBe(true);
  });

  it("goes to the next to sign in once the last that had it is signed out or has run out", () => {
    const { devices, advance } = setup();
    const first = devices.add({ kind: "browser", name: "first" });
    devices.add({ kind: "browser", name: "second" });
    devices.revoke(first.device.id);
    expect(names(devices)).toEqual([]);
    advance(1000);
    devices.add({ kind: "browser", name: "third" });
    expect(names(devices)).toEqual(["third"]);
    advance(BROWSER_SESSION_MS);
    expect(devices.managed()).toBe(false);
    devices.add({ kind: "browser", name: "fourth" });
    expect(names(devices)).toEqual(["fourth"]);
  });

  it("stays with a browser that signs in again, with its ask, also after its 90 days", () => {
    const { h, devices, advance } = setup();
    const first = devices.add({ kind: "browser", name: "first" });
    const second = devices.add({ kind: "browser", name: "second", appOf: "install" });
    devices.ask(second.device.id);
    const again = devices.add({ kind: "browser", name: "first", before: devices.signedInBefore(first.token)!.id });
    expect(again.device.canManage).toBe(true);
    const asks = devices.add({ kind: "browser", name: "second", before: devices.signedInBefore(second.token)!.id });
    expect(asks.device.canManage).toBe(false);
    expect(devices.asks().map((a) => a.id)).toEqual([asks.device.id]);
    expect(devices.appsOf().get(asks.device.id)).toBe("install");
    // The one each was is gone.
    expect(devices.list().filter((d) => d.kind === "browser")).toHaveLength(2);

    advance(BROWSER_SESSION_MS);
    // Expired, so it opens nothing, but it still says who this browser was.
    expect(devices.verify(again.token)).toBeNull();
    devices.add({ kind: "browser", name: "other" });
    const { n } = h.db.prepare("SELECT count(*) AS n FROM devices WHERE kind = 'browser'").get() as { n: number };
    expect(n).toBe(1);
  });

  it("isn't kept by a cookie that was signed out, or is no browser's", () => {
    const { devices } = setup();
    const first = devices.add({ kind: "browser", name: "first" });
    devices.revoke(first.device.id);
    expect(devices.signedInBefore(first.token)).toBeNull();
    expect(devices.signedInBefore(devices.add({ kind: "client", name: "agent" }).token)).toBeNull();
    expect(devices.signedInBefore("nonsense")).toBeNull();
    expect(devices.signedInBefore(`${first.device.id}.wrong`)).toBeNull();
  });

  it("is kept by an expired browser over one that signs in at the same time", () => {
    const { devices, advance } = setup();
    const first = devices.add({ kind: "browser", name: "first" });
    advance(BROWSER_SESSION_MS);
    const before = devices.signedInBefore(first.token);
    expect(before?.name).toBe("first");
    const again = devices.add({ kind: "browser", name: "first", before: before!.id });
    devices.add({ kind: "browser", name: "stranger" });
    expect(names(devices)).toEqual(["first"]);
    expect(again.device.canManage).toBe(true);
  });

  it("is given and taken away, but never from the last, and never given to an agent or a machine", () => {
    const { devices } = setup();
    const first = devices.add({ kind: "browser", name: "first" }).device;
    const second = devices.add({ kind: "browser", name: "second" }).device;
    expect(() => devices.setCanManage(first.id, false)).toThrow(/last device that can manage/);
    expect(devices.setCanManage(second.id, true).canManage).toBe(true);
    expect(devices.setCanManage(first.id, false).canManage).toBe(false);
    expect(() => devices.setCanManage(second.id, false)).toThrow(/last device that can manage/);
    // Taking away what one hasn't got changes nothing, the last or not.
    expect(devices.setCanManage(first.id, false).canManage).toBe(false);
    for (const kind of ["client", "connector", "runner"] as const) {
      const { id } = devices.add({ kind, name: kind }).device;
      expect(() => devices.setCanManage(id, true)).toThrow(/Only a browser/);
    }
    expect(() => devices.setCanManage("nobody", true)).toThrow(/not found/);
    expect(names(devices)).toEqual(["second"]);
  });

  it("isn't blocked by a device whose cookie is from another sign-in setup", () => {
    const store = openServerStore(":memory:");
    const under = (sessionMark: string) =>
      createDevicesService({ server: store, now: () => new Date("2026-01-01T00:00:00.000Z") }, { sessionMark });
    const old = under("aaaaaaaa").add({ kind: "browser", name: "old" });
    const now = under("bbbbbbbb");
    expect(now.managed()).toBe(false);
    const fresh = now.add({ kind: "browser", name: "new" });
    expect(fresh.device.canManage).toBe(true);
    // It doesn't make the new one any less the last, and the page that asks before signing out is told so.
    expect([now.managed(), now.managed(fresh.device.id)]).toEqual([true, false]);
    expect(() => now.setCanManage(fresh.device.id, false)).toThrow(/last device/);
    // Its cookie reads after all (the setup was put back): it counts again.
    expect(now.verify(old.token)?.canManage).toBe(true);
    expect(now.managed(fresh.device.id)).toBe(true);
    expect(now.setCanManage(fresh.device.id, false).canManage).toBe(false);
    store.close();
  });

  it("shows no ask of a device whose cookie is from another sign-in setup, as nobody waits there", () => {
    const store = openServerStore(":memory:");
    const under = (sessionMark: string) =>
      createDevicesService({ server: store, now: () => new Date("2026-01-01T00:00:00.000Z") }, { sessionMark });
    const before = under("aaaaaaaa");
    before.add({ kind: "browser", name: "first" });
    const old = before.add({ kind: "browser", name: "old" });
    before.ask(old.device.id);
    expect(before.asks()).toHaveLength(1);
    const now = under("bbbbbbbb");
    expect(now.asks()).toEqual([]);
    now.verify(old.token);
    expect(now.asks().map((ask) => ask.id)).toEqual([old.device.id]);
    store.close();
  });
});

describe("asking to manage Cortex", () => {
  it("is one ask however often, gone once answered, taken back or signed out", () => {
    const { h, devices, advance } = setup();
    const first = devices.add({ kind: "browser", name: "first" }).device;
    const [a, b, c, d] = ["a", "b", "c", "d"].map((name) => devices.add({ kind: "browser", name }).device);
    devices.ask(a!.id);
    advance(1000);
    h.events.length = 0;
    devices.ask(a!.id);
    expect(h.events).toEqual([]);
    for (const { id } of [b!, c!, d!]) devices.ask(id);
    expect(h.events).toContainEqual({ type: "devices.changed" });
    expect(devices.asks()[0]).toEqual({
      id: a!.id,
      name: "a",
      signedInAt: "2026-01-01T00:00:00.000Z",
      askedAt: "2026-01-01T00:00:00.000Z",
    });
    devices.setCanManage(a!.id, true);
    devices.endAsk(b!.id);
    devices.revoke(c!.id);
    expect(devices.asks().map((x) => x.name)).toEqual(["d"]);
    // One that can has nothing to ask, and an answer that comes second finds nothing to do.
    devices.ask(first.id);
    devices.endAsk(b!.id);
    expect(devices.asks().map((x) => x.name)).toEqual(["d"]);
    const agent = devices.add({ kind: "client", name: "agent" }).device;
    expect(() => devices.ask(agent.id)).toThrow(/not found/);
  });
});
