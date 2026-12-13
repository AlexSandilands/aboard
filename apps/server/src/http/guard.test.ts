import { DEVICES_PATH, FLEET_CONNECT_PATH, SESSION_PATH } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";

// A board the user opened to their own network (ADR 0027): other computers get the path machines connect at, and nothing
// else. The rest of the localhost guard is tested in routes.test.ts, and a runner's in fleetApi.routes.test.ts.

const LAN = "192.168.1.30";
const TAILNET = "100.101.102.103";

function boardOnTheNetwork(token?: string) {
  const h = createTestHarness({ bind: "private", ...(token ? { token } : {}) });
  const from = (peer: string, path: string, init: RequestInit = {}) =>
    h.app.request(
      path,
      { ...init, headers: { host: "127.0.0.1:4317", ...(init.headers as Record<string, string>) } },
      { incoming: { socket: { remoteAddress: peer } } },
    );
  return { h, from };
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe("a board that listens on the user's network", () => {
  it("refuses every route but the one machines connect at to another computer, whatever it sends", async () => {
    const { h, from } = boardOnTheNetwork("the board's token");
    const { token } = h.services.devices.add({ kind: "runner", name: "engine" });
    const routes = new Set(h.app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`));
    expect(routes.size).toBeGreaterThan(100);
    for (const route of routes) {
      const [method = "GET", pattern = "/"] = route.split(" ");
      const path = pattern.replace(/:\w+(\{[^}]*\})?/g, "1").replaceAll("*", "x");
      if (path === FLEET_CONNECT_PATH) continue;
      for (const credential of [token, "the board's token"]) {
        const res = await from(LAN, path, { method, headers: bearer(credential) });
        expect([route, res.status]).toEqual([route, 403]);
      }
    }
    for (const path of ["/", "/index.html", "/mcp", "/events", SESSION_PATH]) {
      expect([path, (await from(TAILNET, path)).status]).toEqual([path, 403]);
    }
  });

  it("answers a machine with its credential there, and nobody without one", async () => {
    const { h, from } = boardOnTheNetwork();
    const { device, token } = h.services.devices.add({ kind: "runner", name: "engine" });
    const asked = { headers: { host: "bridge.local:4317", ...bearer(token) } };
    for (const peer of [LAN, TAILNET, "127.0.0.1"]) {
      expect([peer, (await from(peer, FLEET_CONNECT_PATH, asked)).status]).toEqual([peer, 200]);
    }
    expect((await from(LAN, FLEET_CONNECT_PATH)).status).toBe(401);
    h.services.devices.revoke(device.id);
    expect((await from(LAN, FLEET_CONNECT_PATH, asked)).status).toBe(401);
  });

  it("still answers this computer, and only for itself", async () => {
    const { from } = boardOnTheNetwork();
    expect((await from("127.0.0.1", "/api/board")).status).toBe(200);
    expect((await from("::1", DEVICES_PATH)).status).toBe(200);
    // A proxy here would pass its own clients off as this computer.
    const forwarded = { headers: { "x-forwarded-for": LAN } };
    expect((await from("127.0.0.1", "/api/board", forwarded)).status).toBe(403);
  });
});
