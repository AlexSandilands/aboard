import { SESSION_PATH } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";

// A runner the user opened to their own network (ADR 0015): other computers get its machine API, and nothing else. The
// rest of the localhost guard is tested in app.test.ts and fleetApi.routes.test.ts; a Cortex's guard, where machines
// connect and join, in publicGuard.test.ts and fleetJoin.test.ts.

const LAN = "192.168.1.30";
const TAILNET = "100.101.102.103";

/** `/machine/` is where the machine API was before protocol 2 (guard.ts). */
const isMachineApi = (path: string) => path.startsWith("/fleet/") || path.startsWith("/machine/");

function runnerOnTheNetwork(token?: string) {
  const h = createTestHarness({ role: "runner", bind: "private", ...(token ? { token } : {}) });
  const from = (peer: string, path: string, init: RequestInit = {}) =>
    h.app.request(
      path,
      { ...init, headers: { host: "127.0.0.1:4318", ...(init.headers as Record<string, string>) } },
      { incoming: { socket: { remoteAddress: peer } } },
    );
  return { h, from };
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe("a runner that listens on the user's network", () => {
  it("refuses every route but the machine API to another computer, whatever it sends", async () => {
    const { h, from } = runnerOnTheNetwork("the runner's token");
    const routes = new Set(h.app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`));
    expect(routes.size).toBeGreaterThan(100);
    for (const route of routes) {
      const [method = "GET", pattern = "/"] = route.split(" ");
      const path = pattern.replace(/:\w+(\{[^}]*\})?/g, "1").replaceAll("*", "x");
      if (isMachineApi(path)) continue;
      const res = await from(LAN, path, { method, headers: bearer("the runner's token") });
      expect([route, res.status]).toEqual([route, 403]);
    }
    for (const path of ["/", "/index.html", "/mcp", "/events", SESSION_PATH]) {
      expect([path, (await from(TAILNET, path)).status]).toEqual([path, 403]);
    }
  });

  it("still answers this computer, and only for itself", async () => {
    const { from } = runnerOnTheNetwork();
    expect((await from("127.0.0.1", "/api/board")).status).toBe(200);
    expect((await from("::1", "/api/health")).status).toBe(200);
    // A proxy here would pass its own clients off as this computer.
    const forwarded = { headers: { "x-forwarded-for": LAN } };
    expect((await from("127.0.0.1", "/api/board", forwarded)).status).toBe(403);
  });
});
