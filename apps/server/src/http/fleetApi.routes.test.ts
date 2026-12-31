import { randomUUID } from "node:crypto";
import {
  BRAND,
  FLEET_PROVIDERS_PATH,
  MACHINE_PROTOCOL_VERSION,
  MachineDescriptor,
  MachineProviderReport,
  MachineSession,
  MachineStatus,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { CONNECTION_PAIRING_ID } from "../fleet/runner/outward.ts";
import { createTestHarness } from "../test/harness.ts";
import { asConnected } from "./guard.ts";

const TAILNET_HOST = "100.101.102.103:4318";

function runner(overrides: Parameters<typeof createTestHarness>[0] = {}) {
  // An empty environment for the self-updater, so a runner service's SERVICE and LAUNCHER don't reach it.
  const runnerHost = overrides.integrations?.runnerHost;
  const h = createTestHarness({
    role: "runner",
    ...overrides,
    integrations: {
      ...overrides.integrations,
      runnerHost: { ...runnerHost, update: { env: {}, ...runnerHost?.update } },
    },
  });
  const bridge = { instanceId: randomUUID(), name: "bridge" };
  /** A request as a board on the tailnet sends it: the runner's address as Host, no Origin. */
  const remote = (path: string, init: Parameters<typeof h.request>[1] = {}) =>
    h.request(path, { ...init, headers: { host: TAILNET_HOST, ...(init.headers as Record<string, string>) } });
  /** A call of the board's, over the connection the runner opened to it (outward.ts). */
  const board = (path: string, init: { method?: string; json?: unknown } = {}) => {
    const request = new Request(`http://127.0.0.1${path}`, {
      method: init.method ?? "GET",
      ...(init.json === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(init.json) }),
    });
    const pairing = {
      tokenId: CONNECTION_PAIRING_ID,
      board: bridge,
      pairedAt: new Date().toISOString(),
      lastUsedAt: null,
    };
    return h.app.fetch(asConnected(request, pairing));
  };
  return { h, bridge, remote, board };
}

describe("machine descriptor", () => {
  it("says who a runner is, without a token, to a board on another machine", async () => {
    const instanceId = randomUUID();
    const { remote } = runner({ instanceId });
    const res = await remote("/machine/descriptor");
    expect(res.status).toBe(200);
    expect(MachineDescriptor.parse(await res.json())).toMatchObject({
      id: BRAND.id,
      instanceId,
      version: BRAND.version,
      protocolVersion: MACHINE_PROTOCOL_VERSION,
      role: "runner",
      capabilities: [
        "status",
        "update",
        "tasks",
        "runs",
        "t3",
        "sessions",
        "sail",
        "t3Connect",
        "launchTokens",
        "tasklessJobs",
        "releaseIfIdle",
        "prerequisiteFixes",
        "launchHandOver",
        "codeState",
        "t3Runs",
        "attachmentsBack",
        "reassign",
        "projectWork",
        "detachedSessions",
        "boards",
        "providerReports",
        "checklistProposals",
        "skills",
        "boardAccess",
        "activityReports",
        "baseMergeChecks",
        "imports",
        "fsBrowse",
        "projectIcons",
        "folderRemotes",
        "t3Catalog",
        "targetBranch",
        "logs",
        "commandClaims",
        "checkouts",
        "t3Projects",
      ],
      paired: false,
    });
  });

  it("is served by a Cortex too, at its own address only, and a Cortex has no other machine route", async () => {
    const h = createTestHarness();
    const local = await h.request("/machine/descriptor");
    expect(MachineDescriptor.parse(await local.json())).toMatchObject({ role: "cortex", capabilities: [] });
    expect((await h.request("/machine/descriptor", { headers: { host: TAILNET_HOST } })).status).toBe(403);
    // Past the guard with a machine's credential, which opens the machine API alone.
    const { token } = h.services.devices.add({ kind: "runner", name: "engine" });
    expect((await h.request("/fleet/session", { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
  });
});

describe("the board's calls over the connection", () => {
  it("open the session, which says which board it is for", async () => {
    const { h, bridge, board } = runner();
    const res = await board("/fleet/session");
    expect(res.status).toBe(200);
    expect(MachineSession.parse(await res.json())).toMatchObject({
      board: bridge,
      machine: { instanceId: h.instanceId },
    });
  });

  it("serve only what never moved at the machine API's old place", async () => {
    const { remote, board } = runner();
    for (const path of ["/machine/session", "/machine/update"]) {
      expect((await remote(path, { method: "POST", json: {} })).status).toBe(401);
    }
    expect((await board("/machine/session")).status).toBe(404);
    expect((await board("/fleet/descriptor")).status).toBe(404);
  });
});

describe("status and updates over the machine API", () => {
  it("answers a paired board with the runner's status, and nobody else", async () => {
    const { remote, board } = runner({
      integrations: { runnerHost: { logins: { find: () => null } } },
    });
    expect((await remote("/fleet/status")).status).toBe(401);
    const res = await board("/fleet/status");
    expect(MachineStatus.parse(await res.json())).toMatchObject({
      version: BRAND.version,
      runsInFlight: 0,
      logins: [{ name: "claude", state: "missing" }, { name: "codex" }, { name: "gh" }, { name: "git" }],
      update: { state: "idle" },
      selfUpdate: false,
    });
  });

  it("takes an update request only from its board, for a real version, and says when it can't update itself", async () => {
    const { remote, board } = runner();
    const update = (json: unknown) => board("/machine/update", { method: "POST", json });
    expect((await remote("/machine/update", { method: "POST", json: { version: "9.9.9" } })).status).toBe(401);
    expect((await update({ version: "../../etc" })).status).toBe(400);
    // A runner under test wasn't installed by the script and runs under no service.
    const refused = await update({ version: "9.9.9" });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("install script");
    // Its own version is nothing to do.
    const same = await update({ version: BRAND.version });
    expect(await same.json()).toMatchObject({ state: "idle" });
  });
});

describe("the providers report over the machine API", () => {
  it("reads each part asked for on its own: one that fails says why, and the others still answer", async () => {
    const { h, remote, board } = runner({
      integrations: {
        providerProbes: { resolve: () => null, readFile: () => null },
        agentModelProbes: { resolve: () => null },
      },
    });
    h.services.settings.update({ providers: [{ id: "claude-code", enabled: true }] });
    h.integrations.providerLimits = () => Promise.reject(new Error("claude timed out"));
    h.integrations.userMcpServers = (provider) => Promise.resolve(provider === "claude-code" ? ["linear"] : null);
    const ask = { method: "POST", json: { parts: ["providers", "limits", "userMcp"] } };
    expect((await remote(FLEET_PROVIDERS_PATH, ask)).status).toBe(401);
    const res = await board(FLEET_PROVIDERS_PATH, ask);
    expect(res.status).toBe(200);
    const report = MachineProviderReport.parse(await res.json());
    expect(report.providers).toMatchObject({ ok: true });
    expect(report.providers?.ok && report.providers.value.providers.map((p) => p.id)).toContain("claude-code");
    expect(report.limits).toMatchObject({ ok: false, error: "claude timed out" });
    expect(report.userMcp).toMatchObject({ ok: true, value: { "claude-code": ["linear"] } });
    // Only the parts asked for.
    expect(report.models).toBeUndefined();
  });
});

describe("the machine's own T3 Code over the machine API", () => {
  it("is reported in the status", async () => {
    const { board } = runner({ integrations: { runnerHost: { logins: { find: () => null } } } });
    const res = await board("/fleet/status");
    // The harness's T3 home has no runtime file: T3 Code isn't running there.
    expect(MachineStatus.parse(await res.json()).t3).toEqual({ state: "not-running", detail: null });
  });

  it("is connected by its board, which gets the state back and never the token", async () => {
    const { h, remote, board } = runner();
    const connect = (json: unknown) => board("/fleet/t3/connect", { method: "POST", json });
    expect((await remote("/fleet/t3/connect", { method: "POST", json: { value: "cli-token" } })).status).toBe(401);
    expect((await connect({ value: "  " })).status).toBe(400);
    const res = await connect({ value: "cli-token" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(text).not.toContain("cli-token");
    expect(JSON.parse(text)).toEqual({ t3: { state: "not-running", detail: null }, warning: null });
    expect(h.services.settings.t3Token()).toBe("cli-token");
  });
});

describe("the guard on a runner", () => {
  it("answers nothing but the descriptor that doesn't come over the connection, loopback included", async () => {
    const { h, remote } = runner();
    for (const path of ["/fleet/session", "/fleet/anything-added-later", "/machine/pair"]) {
      expect([path, (await remote(path)).status]).toEqual([path, 401]);
      expect([path, (await h.request(path)).status]).toEqual([path, 401]);
      expect([path, (await remote(path, { headers: { authorization: "Bearer nope.nope" } })).status]).toEqual([
        path,
        401,
      ]);
    }
  });

  it("never answers a browser on the machine API", async () => {
    const { h, remote } = runner();
    for (const origin of ["https://evil.example", "http://127.0.0.1:4317", "null"]) {
      expect((await remote("/machine/descriptor", { headers: { origin } })).status).toBe(403);
      expect((await h.request("/machine/descriptor", { headers: { origin } })).status).toBe(403);
    }
  });

  it("answers the machine API by address or Tailscale name, not by a name an attacker could rebind", async () => {
    const { h } = runner();
    const status = async (host: string) => (await h.request("/machine/descriptor", { headers: { host } })).status;
    expect(await status("127.0.0.1:4318")).toBe(200);
    expect(await status("192.168.1.20:4318")).toBe(200);
    expect(await status("[fd7a:115c:a1e0::1]:4318")).toBe(200);
    expect(await status("engine.tail1234.ts.net")).toBe(200);
    expect(await status("evil.example:4318")).toBe(403);
    expect(await status("ts.net.evil.example")).toBe(403);
  });

  it("keeps everything else local: a remote Host is refused", async () => {
    const { h, remote } = runner({ token: "board-secret" });
    const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
    expect((await remote("/api/board", { headers: bearer("board-secret") })).status).toBe(403);
    expect((await remote("/mcp", { method: "POST", headers: bearer("board-secret") })).status).toBe(403);
    // Locally the runner's own optional token still rules.
    expect((await h.request("/api/board")).status).toBe(401);
    expect((await h.request("/api/board", { headers: bearer("board-secret") })).status).toBe(200);
    // Nor does it open the machine API.
    expect((await remote("/fleet/session", { headers: bearer("board-secret") })).status).toBe(401);
  });

  it("refuses what a proxy on its machine forwards to anything but the machine API", async () => {
    const { h } = runner();
    // A reverse proxy's requests come from loopback with a local Host, so only its own headers give it away.
    for (const header of ["x-forwarded-for", "forwarded", "x-real-ip", "x-forwarded-host"]) {
      const forwarded = { [header]: "203.0.113.9" };
      for (const path of ["/api/board", "/api/health", "/events", "/mcp"]) {
        expect([header, path, (await h.request(path, { headers: forwarded })).status]).toEqual([header, path, 403]);
      }
      expect((await h.request("/machine/descriptor", { headers: forwarded })).status).toBe(200);
      expect((await h.request("/fleet/session", { headers: forwarded })).status).toBe(401);
    }
  });

  it("listening beyond loopback, refuses local-only routes when it can't see that the peer is local", async () => {
    const { h } = runner({ bind: "private" });
    // No socket here, so no peer address: a Host header alone must not be enough.
    expect((await h.request("/api/board")).status).toBe(403);
    expect((await h.request("/api/health")).status).toBe(403);
    expect((await h.request("/machine/descriptor")).status).toBe(200);
  });
});
