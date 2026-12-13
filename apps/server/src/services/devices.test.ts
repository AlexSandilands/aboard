import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { BROWSER_SESSION_MS } from "./devices.ts";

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

  it("end for a browser 90 days after it signed in, however much it was used, and for nothing else", () => {
    const { h, devices, advance } = setup();
    const browser = devices.add({ kind: "browser", name: "Firefox" });
    const laptop = devices.add({ kind: "client", name: "Laptop" });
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
