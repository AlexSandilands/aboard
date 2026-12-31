import {
  INSTALL_FILES,
  ACTOR_HEADER,
  APP_SIGN_IN_PATH,
  COMMAND_FILES_PATH,
  COMMANDS_PATH,
  DEVICES_PATH,
  FLEET_CONNECT_PATH,
  FLEET_JOIN_PATH,
  GITHUB_APP_CONNECT_PATH,
  GITHUB_APP_PATH,
  JOIN_CODES_PATH,
  SESSION_PATH,
  SIGN_IN_PAGE_PATH,
  SIGN_OUT_PATH,
  SIGN_IN_PATH,
  type BoardEvent,
} from "@repo/contracts";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { createMachineToolCaller } from "../mcp/server.ts";
import { connectForm, createFakeGithubApp } from "../test/fakeGithubApp.ts";
import { createTestHarness } from "../test/harness.ts";
import type { RedirectSignIn } from "../integrations/signIn/types.ts";
import { browserWith, signInBrowser, testBrowser } from "../test/signIn.ts";
import { UNUSED_CREDENTIAL_MS } from "../services/access/devices.ts";
import type { SignInConfig } from "../signInConfig.ts";
import { LOCAL_SIGN_IN, TEST_SIGN_IN } from "../test/serverConfig.ts";
import { asRequester } from "../services/requester.ts";

const HOST = "board.example.com";
const ORIGIN = `https://${HOST}`;

const PUBLIC_SIGN_IN: SignInConfig = {
  provider: { kind: "workos", apiKey: "sk_test", clientId: "client_test" },
  ownerEmail: "owner@example.com",
  origin: ORIGIN,
  cookieSecret: "a cookie secret that only tests use",
};

/** The writes of a Cortex by who may make them (`sorts every route`), a task's own left out. */
const AGENTS_WRITE = [
  "DELETE /api/recurring/:id",
  "PATCH /api/recurring/:id",
  "POST /api/attachments",
  "POST /api/integrations/t3/connect",
  "POST /api/integrations/t3/import",
  "POST /api/integrations/t3/import-projects",
  "POST /api/integrations/t3/test",
  "POST /api/projects",
  "POST /api/projects/:id/recurring",
  "POST /api/tasks",
];
const OWNER_WRITES_ANYWHERE = [
  "DELETE /api/fleet/:id/projects/:projectId/clone",
  "DELETE /api/github-app",
  "DELETE /api/projects/:id",
  "DELETE /api/session/ask",
  "DELETE /api/skill-library/:name",
  "PATCH /api/fleet/:id/providers/:provider/board",
  "PATCH /api/projects/:id",
  "PATCH /api/settings",
  "POST /api/fleet/:id/check",
  "POST /api/fleet/:id/project-checks",
  "POST /api/fleet/:id/projects/:projectId/check",
  "POST /api/fleet/:id/projects/:projectId/clone",
  "POST /api/fleet/:id/projects/:projectId/t3",
  "POST /api/fleet/:id/providers/:provider/board",
  "POST /api/fleet/:id/readiness",
  "POST /api/fleet/:id/t3/connect",
  "POST /api/fleet/providers/rescan",
  "POST /api/projects/:id/checklist/generate",
  "POST /api/projects/:id/checklist/run",
  "POST /api/projects/general",
  "POST /api/projects/reorder",
  "POST /api/sail/auto-pauses/resume",
  "POST /api/sail/pause",
  "POST /api/sail/resume",
  "POST /api/sail/runs/:id/dismiss",
  "POST /api/sail/runs/:id/retry",
  "POST /api/session/ask",
  "POST /api/settings/ask",
  "POST /api/settings/time-zone",
  "POST /api/skill-library",
  "POST /api/skill-sync/:machineId/skills/:name/keep",
  "POST /api/skill-sync/:machineId/sync",
  "POST /api/suggestions/:id/accept",
  "POST /api/suggestions/:id/reject",
  "PUT /api/fleet/:id/cli-path",
  "PUT /api/fleet/:id/projects/:projectId",
  "PUT /api/projects/:id/checklist",
  "PUT /api/skill-library/:name",
  "PUT /api/skill-library/:name/switch",
];
const MANAGERS_WRITE = [
  "DELETE /api/devices/:id",
  "DELETE /api/devices/:id/ask",
  "DELETE /api/fleet/:id",
  "DELETE /api/fleet/:id/fixes/:fix",
  "DELETE /api/fleet/join-codes/:id",
  "DELETE /api/passkeys/:id",
  "DELETE /api/recurring/:id",
  "DELETE /api/sail/custom/:id",
  "DELETE /api/sail/custom/:id/request",
  "PATCH /api/devices/:id",
  "PATCH /api/fleet/:id",
  "PATCH /api/passkeys/:id",
  "PATCH /api/recurring/:id",
  "PATCH /api/sail/custom/:id",
  "PATCH /api/sail/engine",
  "POST /api/devices",
  "POST /api/devices/sign-out-others",
  "POST /api/fleet/:id/fixes",
  "POST /api/fleet/:id/replace",
  "POST /api/fleet/:id/update",
  "POST /api/fleet/join-codes",
  "POST /api/projects/:id/recurring",
  "POST /api/sail/custom",
  "POST /api/sail/custom/:id/approve",
  "POST /api/sail/custom/import",
  "POST /api/sail/custom/test-script",
  "POST /api/sail/hints/dismiss",
  "POST /api/sail/orchestrate/:id/run",
  "POST /api/sail/runs/delete",
  "PUT /api/devices/:id/can-manage",
  "PUT /api/fleet/:id/pass-on-yes",
  "PUT /api/fleet/:id/trust",
  "PUT /api/sail/board/:automation",
  "PUT /api/sail/custom/:id/machine",
  "PUT /api/sail/fleet/:id/limits",
  "PUT /api/sail/improve/:automation",
  "PUT /api/sail/orchestrate/:id/machine",
  "PUT /api/sail/projects/:id/:automation",
  "PUT /api/sail/projects/:id/epics/:epicId/:automation",
];

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** What Railway's proxy sets on a request it forwards. */
const RAILWAY = { "x-real-ip": "203.0.113.7", "x-forwarded-proto": "https", "x-forwarded-host": HOST };

/** A server as it runs at a Railway address, and requests as its proxy would send them. */
function railway(integrations: NonNullable<Parameters<typeof createTestHarness>[0]>["integrations"] = {}) {
  const h = createTestHarness({
    role: "cortex",
    bind: "public",
    proxy: "railway",
    signIn: PUBLIC_SIGN_IN,
    integrations,
  });
  const ask = (path: string, headers: Record<string, string | undefined> = {}, peer: string | null = "100.64.0.2") => {
    const all = { host: HOST, ...RAILWAY, authorization: `Bearer ${h.credential}`, ...headers };
    const sent = Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined);
    return h.app.request(path, { headers: new Headers(sent) }, { incoming: { socket: { remoteAddress: peer } } });
  };
  return { h, ask };
}

describe("a cloud server's guard", () => {
  it("answers no route without a credential but health, the sign-in pages, where an app connects and where a machine joins", async () => {
    const h = createTestHarness({ role: "cortex" });
    const open = new Set<string>();
    const asked = h.app.routes.filter((route) => route.method !== "ALL" && !route.path.includes("*"));
    expect(asked.length).toBeGreaterThan(150);
    for (const { method, path } of asked) {
      const url = path.replace(/:\w+(\{[^}]*\})?/g, "x");
      const res = await h.app.request(url, { method, headers: { host: "127.0.0.1:4317" } });
      if (res.status !== 401) open.add(`${method} ${path}`);
    }
    expect([...open].toSorted()).toEqual([
      "GET /.well-known/oauth-authorization-server",
      "GET /.well-known/oauth-protected-resource",
      "GET /api/health",
      "GET /auth",
      "GET /auth/app",
      "GET /auth/callback",
      "GET /auth/cli",
      "GET /auth/cli/code",
      "GET /auth/sign-in",
      "GET /auth/signed-out",
      "GET /auth/stand-in",
      "GET /fleet/join",
      "GET /oauth/authorize",
      "GET /oauth/confirm",
      "POST /auth/app",
      "POST /auth/app/token",
      "POST /auth/cli",
      "POST /auth/cli/code",
      "POST /auth/cli/token",
      "POST /auth/sign-out",
      "POST /fleet/join",
      "POST /oauth/confirm",
      "POST /oauth/register",
      "POST /oauth/token",
    ]);
  });

  it("opens the files a browser installs the app from to anybody, to read, and says nothing of boards by them", async () => {
    const h = createTestHarness({ role: "cortex" });
    const status = async (path: string, method = "GET") =>
      (await h.app.request(path, { method, headers: { host: "127.0.0.1:4317" } })).status;
    expect(INSTALL_FILES).toContain("/app.webmanifest");
    // Past the guard: the harness has no web app to serve them from.
    for (const path of INSTALL_FILES) expect([path, await status(path)]).toEqual([path, 404]);
    for (const path of INSTALL_FILES) expect([path, await status(path, "POST")]).toEqual([path, 401]);
    for (const path of ["/icons/other.png", "/icons/", "/b/some-board/app.webmanifest", "/logo.png"]) {
      expect([path, await status(path)]).toEqual([path, 401]);
    }
  });

  it("refuses a path nothing answers too, rather than saying what is there", async () => {
    const h = createTestHarness({ role: "cortex" });
    const headers = { host: "127.0.0.1:4317" };
    expect((await h.app.request("/api/nothing", { headers })).status).toBe(401);
    expect((await h.app.request("/api/health/", { headers })).status).toBe(401);
    expect((await h.app.request("/auth/sign-in/x", { headers })).status).toBe(401);
    expect((await h.app.request("/api/health", { method: "POST", headers })).status).toBe(401);
    expect((await h.app.request("/api/board", { method: "OPTIONS", headers })).status).toBe(401);
  });

  it("sends a browser that opens a page to sign in, and back to that page", async () => {
    const h = createTestHarness({ role: "cortex" });
    const headers = { host: "127.0.0.1:4317", accept: "text/html,*/*" };
    const res = await h.app.request("/?task=42", { headers });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${SIGN_IN_PAGE_PATH}?returnTo=%2F%3Ftask%3D42`);
    // A program gets a status it can act on, whatever it accepts.
    const api = await h.app.request("/api/board", { headers });
    expect(api.status).toBe(401);
    expect(api.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("takes a credential in the header, never in the URL, and refuses a wrong one", async () => {
    const h = createTestHarness({ role: "cortex" });
    const ask = (path: string, authorization?: string) =>
      h.app.request(path, { headers: { host: "127.0.0.1:4317", ...(authorization ? { authorization } : {}) } });
    expect((await ask("/api/board", `Bearer ${h.credential}`)).status).toBe(200);
    expect((await ask(`/api/board?token=${h.credential}`)).status).toBe(401);
    const id = h.credential!.split(".")[0]!;
    for (const wrong of ["", ".", id, `${id}.`, `${id}.wrong`, `nobody.${h.credential!.split(".")[1]}`]) {
      expect((await ask("/api/board", `Bearer ${wrong}`)).status).toBe(401);
    }
    expect((await ask("/api/board", `Basic ${h.credential}`)).status).toBe(401);
  });

  it("answers only at its own address, and no page of another site", async () => {
    const h = createTestHarness({ role: "cortex" });
    const status = async (headers: Record<string, string>) => (await h.request("/api/board", { headers })).status;
    expect(await status({})).toBe(200);
    expect(await status({ host: "127.0.0.1:9999" })).toBe(403);
    expect(await status({ host: "evil.example" })).toBe(403);
    expect(await status({ origin: "http://127.0.0.1:4317" })).toBe(200);
    expect(await status({ origin: "https://evil.example" })).toBe(403);
    expect(await status({ origin: "null" })).toBe(403);
    // Vite's port is a board's, never a cloud server's.
    expect(await status({ origin: "http://127.0.0.1:5317" })).toBe(403);
  });

  it("takes a browser's write only with an Origin of its own", async () => {
    const h = createTestHarness({ role: "cortex" });
    const browser = await signInBrowser(h);
    const write = (origin?: string) =>
      browser.request("/api/projects", {
        method: "POST",
        json: { title: "x" },
        ...(origin ? { origin } : { origin: null }),
      });
    expect((await write()).status).toBe(403);
    expect((await write("https://evil.example")).status).toBe(403);
    expect((await write("http://127.0.0.1:4317")).status).not.toBe(403);
    expect((await browser.request("/api/board")).status).toBe(200);
  });

  it("keeps a browser's credential in its cookie and an app's out of one", async () => {
    const h = createTestHarness({ role: "cortex" });
    const { token } = h.services.devices.add({ kind: "browser", name: "Firefox" });
    expect((await h.request("/api/board", { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
  });

  it("counts an agent's credential as in use from the first request that isn't refused", async () => {
    let now = new Date("2026-01-01T00:00:00.000Z");
    const h = createTestHarness({ role: "cortex", integrations: { now: () => now } });
    const { device, token } = h.services.devices.add({ kind: "client", name: "agent" });
    const headers = { authorization: `Bearer ${token}` };
    const expiry = () => h.services.devices.list().find((d) => d.id === device.id)?.expiresAt;
    // Refused, so nothing has come of it yet.
    const refused = await h.request("/api/settings", { method: "PATCH", headers, json: {} });
    expect(refused.status).toBe(403);
    expect((await h.request("/api/board", { headers: { ...headers, host: "evil.example" } })).status).toBe(403);
    // These the guard lets through, and the route refuses.
    for (const path of [DEVICES_PATH, JOIN_CODES_PATH, FLEET_CONNECT_PATH]) {
      expect([path, (await h.request(path, { headers })).status]).toEqual([path, 403]);
    }
    expect(expiry()).toBe("2026-01-01T00:10:00.000Z");
    now = new Date(now.getTime() + UNUSED_CREDENTIAL_MS - 1);
    expect(await (await h.request(SESSION_PATH, { headers })).json()).toMatchObject({ device: { expiresAt: null } });
    expect(expiry()).toBeNull();
    now = new Date(now.getTime() + UNUSED_CREDENTIAL_MS);
    expect((await h.request("/api/board", { headers })).status).toBe(200);
  });

  it("turns down an agent that comes too late, and a machine's credential stays unused until it joins", async () => {
    let now = new Date("2026-01-01T00:00:00.000Z");
    const h = createTestHarness({ role: "cortex", integrations: { now: () => now } });
    const asks = (["client", "connector", "runner"] as const).map((kind) => {
      const { token } = h.services.devices.add({ kind, name: kind });
      return () => h.request(SESSION_PATH, { headers: { authorization: `Bearer ${token}` } });
    });
    expect((await asks[2]!()).status).toBe(200);
    now = new Date(now.getTime() + UNUSED_CREDENTIAL_MS);
    for (const ask of asks) expect((await ask()).status).toBe(401);
  });

  it("opens the machine API alone to a runner's credential", async () => {
    const h = createTestHarness({ role: "cortex" });
    const { device, token } = h.services.devices.add({ kind: "runner", name: "engine" });
    const status = async (path: string, init: RequestInit = {}) =>
      (await h.request(path, { ...init, headers: { authorization: `Bearer ${token}` } })).status;
    const session = await h.request(SESSION_PATH, { headers: { authorization: `Bearer ${token}` } });
    expect(await session.json()).toMatchObject({ device: { id: device.id, kind: "runner" }, owner: false });
    for (const path of ["/api/board", "/api/settings", "/events", DEVICES_PATH, "/", "/fleet", "/api/session/x"]) {
      expect([path, await status(path)]).toEqual([path, 403]);
    }
    expect(await status("/mcp", { method: "POST" })).toBe(403);
    // Past the guard: this server has no such call yet.
    expect(await status("/fleet/status")).toBe(404);
  });

  it("sorts every route that writes by who may: agents, the owner anywhere, or a device that can manage Cortex", async () => {
    const h = createTestHarness({ role: "cortex", signIn: { ...TEST_SIGN_IN, provider: { kind: "passkey" } } });
    const manager = h.services.devices.add({ kind: "browser", name: "first" });
    const other = h.services.devices.add({ kind: "browser", name: "second" });
    expect([manager.device.canManage, other.device.canManage]).toEqual([true, false]);
    const tasks = /^\/api\/(?:tasks|phases|steps|links|notifications|labels|demo)\//;
    const routes = h.app.routes.filter(
      ({ method, path }) =>
        !["ALL", "GET"].includes(method) && !path.includes("*") && path.startsWith("/api/") && !tasks.test(path),
    );
    // One caller at a time, as the one that can manage Cortex signs the other out on the way.
    const mayUse = async (
      ask: (path: string, init: { method: string; json: object }) => Response | Promise<Response>,
    ) => {
      const open = new Set<string>();
      for (const { method, path } of routes) {
        const url = path.replace(/:\w+(\{[^}]*\})?/g, "x");
        const res = await ask(url, { method, json: {} });
        expect([path, res.status]).not.toEqual([path, 401]);
        if (res.status !== 403) open.add(`${method} ${path}`);
      }
      return open;
    };
    const agents = await mayUse(h.request);
    const anywhere = await mayUse((await browserWith(h, other.token)).request);
    const managing = await mayUse((await browserWith(h, manager.token)).request);

    // A route added later shows up in one of these three. Is it something a start is made of? Then it isn't an agent's.
    // Is it on a Server page of Settings, or a setting of Sail's? Then it takes a device that can manage Cortex.
    expect([...agents].toSorted()).toEqual(AGENTS_WRITE);
    // A rule an agent writes makes tasks that wait for approval, and one the owner writes makes approved ones.
    expect([...agents].filter((r) => !anywhere.has(r)).toSorted()).toEqual([
      "DELETE /api/recurring/:id",
      "PATCH /api/recurring/:id",
      "POST /api/projects/:id/recurring",
    ]);
    expect([...anywhere].filter((r) => !agents.has(r)).toSorted()).toEqual(OWNER_WRITES_ANYWHERE);
    expect([...managing].filter((r) => !anywhere.has(r)).toSorted()).toEqual(MANAGERS_WRITE);
    expect(routes.map((r) => `${r.method} ${r.path}`).filter((r) => !managing.has(r))).toEqual([]);
  });

  it("leaves what a start is made of to the owner's browser", async () => {
    const h = createTestHarness({ role: "cortex" });
    // The stored prompt of a hand-off the owner starts with one click, and Sail's own switch.
    const handoff = { json: { customHandoffs: [] }, method: "PATCH" };
    expect((await h.request("/api/settings", handoff)).status).toBe(403);
    expect((await h.request("/api/settings")).status).toBe(200);
    const on = { method: "PUT", json: { mode: "on" } };
    expect((await h.request("/api/sail/board/start_planned", on)).status).toBe(403);
    const browser = await signInBrowser(h);
    expect((await browser.request("/api/settings", handoff)).status).toBe(200);
    expect((await browser.request("/api/sail/board/start_planned", on)).status).toBe(200);

    // A project anyone may add, but which machine's folder it is (where its work runs) only the owner says.
    const folder = {
      method: "POST",
      json: { title: "Notes", onMachine: { machineId: "m-1", folder: "/home/me/notes" } },
    };
    const refused = await h.request("/api/projects", folder);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("Only the owner can make a project of a folder on a machine");
    expect((await h.request("/api/projects", { method: "POST", json: { title: "Notes" } })).status).not.toBe(403);
    // Past the guard: the service refuses a machine the board doesn't have.
    expect((await browser.request("/api/projects", folder)).status).not.toBe(403);

    // Every path under a project is the owner's, whatever is added there later; a task's starts are the agent's, and
    // its approval decides past the guard.
    expect((await h.request("/api/projects/x/anything", { method: "POST", json: {} })).status).toBe(403);
    for (const start of ["t3-thread", "session", "handoffs/x"]) {
      expect((await h.request(`/api/tasks/x/${start}`, { method: "POST", json: {} })).status).not.toBe(403);
    }
  });

  it("lets the server call itself for a machine's agent", async () => {
    const h = createTestHarness({ role: "cortex" });
    const machine = h.services.fleet.add({
      instanceId: "engine-install",
      name: "engine",
      routes: [{ kind: "socket", deviceId: "engine" }],
    });
    const call = createMachineToolCaller(h.app, h);
    const answer = await call({ name: "board_overview", arguments: {}, actor: "claude" }, machine.id);
    expect(answer.isError).toBe(false);
    // Only that very request: one that looks the same from outside is refused.
    const headers = { host: "127.0.0.1:4317", [ACTOR_HEADER]: "engine" };
    expect((await h.app.request("/mcp", { method: "POST", headers })).status).toBe(401);
  });

  it("won't run without sign-in", () => {
    const h = createTestHarness({ role: "cortex" });
    const { port, webPort, token, userHome, role } = h.config;
    expect(() => createApp({ ...h, config: { port, webPort, token, userHome, role } })).toThrow(/needs sign-in/);
  });
});

describe("a cloud server behind Railway's proxy", () => {
  it("serves what the proxy forwards to its own address", async () => {
    const { ask } = railway();
    const res = await ask("/api/board");
    expect(res.status).toBe(200);
    expect(res.headers.get("strict-transport-security")).toContain("max-age");
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect((await ask("/api/board", { origin: ORIGIN })).status).toBe(200);
    expect((await ask("/api/board", { origin: `http://${HOST}` })).status).toBe(403);
    // It doesn't promise this one, so it may be missing.
    expect((await ask("/api/board", { "x-forwarded-host": undefined })).status).toBe(200);
    // A client can start this list, so it means nothing either way.
    expect((await ask("/api/board", { "x-forwarded-for": "127.0.0.1, 10.0.0.1" })).status).toBe(200);
  });

  it.each<[string, Record<string, string | undefined>]>([
    ["no client address", { "x-real-ip": undefined }],
    ["two client addresses", { "x-real-ip": "127.0.0.1, 203.0.113.7" }],
    ["a client address that isn't one", { "x-real-ip": "localhost" }],
    ["plain http", { "x-forwarded-proto": "http" }],
    ["two protocols", { "x-forwarded-proto": "https, http" }],
    ["no protocol", { "x-forwarded-proto": undefined }],
    ["another host", { "x-forwarded-host": "evil.example" }],
    ["a header Railway doesn't set", { forwarded: "for=127.0.0.1;host=board.example.com;proto=https" }],
    ["none of its headers", { "x-real-ip": undefined, "x-forwarded-proto": undefined, "x-forwarded-host": undefined }],
  ])("refuses a request with %s", async (_, headers) => {
    const { ask } = railway();
    expect((await ask("/api/board", headers)).status).toBe(403);
    expect((await ask(SIGN_IN_PAGE_PATH, { ...headers, authorization: undefined })).status).toBe(403);
  });

  it("refuses a peer that isn't on the host's own network, whatever its headers say", async () => {
    const { ask } = railway();
    expect((await ask("/api/board", {}, "203.0.113.9")).status).toBe(403);
    expect((await ask("/api/board", {}, null)).status).toBe(403);
    expect((await ask("/api/board", {}, "fd12:3456::1")).status).toBe(200);
  });

  it("signs the owner in at the public address", async () => {
    const exchange = vi.fn<RedirectSignIn["exchange"]>(() =>
      Promise.resolve({ email: "Owner@example.com", emailVerified: true }),
    );
    const authorizationUrl = vi.fn<RedirectSignIn["authorizationUrl"]>(
      ({ state }) => `https://sign-in.example/?state=${state}`,
    );
    const { h } = railway({ signInProvider: { kind: "redirect", authorizationUrl, exchange } });
    const browser = testBrowser(h, { origin: ORIGIN, headers: RAILWAY, peer: "100.64.0.2" });
    const started = await browser.request(`${SIGN_IN_PATH}?returnTo=%2F%3Ftask%3D42`);
    const { state, redirectUrl, codeChallenge } = authorizationUrl.mock.calls[0]![0];
    expect(redirectUrl).toBe(`${ORIGIN}/auth/callback`);
    expect(started.headers.get("location")).toBe(`https://sign-in.example/?state=${state}`);

    const back = await browser.request(`/auth/callback?state=${state}&code=good`);
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toBe(`${ORIGIN}/?task=42`);
    const { code, codeVerifier } = exchange.mock.calls[0]![0];
    expect(code).toBe("good");
    expect(createHash("sha256").update(codeVerifier).digest("base64url")).toBe(codeChallenge);

    expect((await browser.request("/api/board")).status).toBe(200);
    const json = { kind: "client", name: "Laptop" };
    expect((await browser.request(DEVICES_PATH, { method: "POST", json })).status).toBe(201);
    expect((await browser.request(DEVICES_PATH, { method: "POST", json, origin: `http://${HOST}` })).status).toBe(403);
  });

  it("logs why it refuses the proxy, once a minute for each reason", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const warn = vi.mocked(console.warn);
    const { ask } = railway();
    const lines = () => warn.mock.calls.map(([line]) => String(line));
    for (let i = 0; i < 3; i++) {
      await ask("/api/board", {}, "203.0.113.9");
      await ask("/api/board", { "x-real-ip": undefined });
      await ask("/api/board", { "x-forwarded-proto": "http" });
      await ask("/api/board", { host: "other.example.com" });
    }
    expect(lines()).toEqual([
      "[guard] refused a request: it came from 203.0.113.9, not a private network",
      "[guard] refused a request: x-real-ip is missing",
      "[guard] refused a request: x-forwarded-proto isn't https",
      `[guard] refused a request: it asked for another host than ${HOST}`,
    ]);
    vi.advanceTimersByTime(61_000);
    await ask("/api/board", { "x-real-ip": undefined });
    expect(lines()).toHaveLength(5);
    // Never why to whoever asked.
    expect(await (await ask("/api/board", { "x-real-ip": undefined })).text()).not.toContain("x-real-ip");
  });

  it("answers the host's health check, which comes straight to it", async () => {
    const { ask } = railway();
    const direct = { "x-real-ip": undefined, "x-forwarded-proto": undefined, "x-forwarded-host": undefined };
    const headers = { ...direct, host: "healthcheck.railway.app", authorization: undefined };
    expect((await ask("/api/health", headers)).status).toBe(200);
    expect((await ask("/api/board", headers)).status).toBe(403);
  });

  it("believes no proxy it wasn't told of", async () => {
    const h = createTestHarness({ role: "cortex" });
    for (const name of [...Object.keys(RAILWAY), "x-forwarded-for", "forwarded", "x-forwarded-port"]) {
      expect([name, (await h.request("/api/board", { headers: { [name]: "127.0.0.1" } })).status]).toEqual([name, 403]);
    }
  });
});

describe.each(["caddy", "tailscale"] as const)("a cloud server behind %s", (proxy) => {
  // What each sets on a request it forwards, from its source.
  const sent = { "x-forwarded-for": "192.168.1.20", "x-forwarded-proto": "https", "x-forwarded-host": HOST };
  const status = async (headers: Record<string, string | undefined> = {}) => {
    const h = createTestHarness({ role: "cortex", bind: "public", proxy, signIn: PUBLIC_SIGN_IN });
    const all = { host: HOST, authorization: `Bearer ${h.credential}`, ...sent, ...headers };
    const given = Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined);
    // A container's peer is Docker's own gateway.
    const peer = { incoming: { socket: { remoteAddress: "172.17.0.1" } } };
    return (await h.app.request("/api/board", { headers: given }, peer)).status;
  };

  it("serves what the proxy forwards to its own address", async () => {
    expect(await status()).toBe(200);
    expect(await status({ "x-forwarded-for": "fd7a:115c:a1e0::1" })).toBe(200);
  });

  it.each<[string, Record<string, string | undefined>]>([
    ["no client address", { "x-forwarded-for": undefined }],
    ["a list, which a client can start", { "x-forwarded-for": "127.0.0.1, 192.168.1.20" }],
    ["plain http", { "x-forwarded-proto": "http" }],
    ["no protocol", { "x-forwarded-proto": undefined }],
    ["another host", { "x-forwarded-host": "evil.example" }],
    ["the client's own x-real-ip", { "x-real-ip": "127.0.0.1" }],
    ["the client's own forwarded", { forwarded: "for=127.0.0.1" }],
  ])("refuses a request with %s", async (_, headers) => {
    expect(await status(headers)).toBe(403);
  });
});

/** A Cortex for this computer (ADR 0041), and requests from a peer of the test's choosing, with no credential. */
function localCortex(bind: "loopback" | "private" = "loopback") {
  const h = createTestHarness({ role: "cortex", bind, signIn: LOCAL_SIGN_IN });
  const ask = (
    path: string,
    {
      peer = "127.0.0.1",
      headers = {},
      method = "GET",
    }: { peer?: string; headers?: Record<string, string>; method?: string } = {},
    body?: string,
  ) =>
    h.app.request(
      path,
      { method, headers: { host: "127.0.0.1:4317", ...headers }, ...(body === undefined ? {} : { body }) },
      { incoming: { socket: { remoteAddress: peer } } },
    );
  return { h, ask };
}

describe("a Cortex with local sign-in", () => {
  it("lets in whoever is on this computer as the owner, a browser and an agent alike, with no credential", async () => {
    const { ask } = localCortex();
    expect((await ask("/api/board")).status).toBe(200);
    expect(
      (await ask("/api/settings", { method: "PATCH", headers: { origin: "http://127.0.0.1:4317" } })).status,
    ).not.toBe(403);
    const session = await ask(SESSION_PATH);
    expect(await session.json()).toMatchObject({
      device: { kind: "browser" },
      owner: true,
      local: true,
      signIn: "local",
      network: false,
    });
    // What only the owner's browser may do, from a page of this server.
    expect((await ask(DEVICES_PATH, { headers: { "sec-fetch-site": "same-origin" } })).status).toBe(200);
    const mcp = await ask("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    });
    expect(mcp.status).not.toBe(401);
    expect(mcp.status).not.toBe(403);
    // Asked to sign in, it goes back where it came from.
    const signIn = await ask(`${SIGN_IN_PAGE_PATH}?returnTo=%2Fstats`, { headers: { "sec-fetch-site": "none" } });
    expect(signIn.status).toBe(302);
    expect(signIn.headers.get("location")).toBe("http://127.0.0.1:4317/stats");
    // Nor is there anything to sign out of: no credential to revoke, and back to the board.
    const signOut = await ask(SIGN_OUT_PATH, { method: "POST", headers: { origin: "http://127.0.0.1:4317" } });
    expect(signOut.status).toBe(303);
    expect(signOut.headers.get("location")).toBe("/");
  });

  it("refuses an agent here what only the owner at a browser does, which a page of this server still does", async () => {
    const { ask } = localCortex();
    // A browser sends Origin with every write and Sec-Fetch-Site with every request; curl and an agent send neither.
    const page = { origin: "http://127.0.0.1:4317" };
    const json = { "content-type": "application/json" };
    // Devices and join codes: their credentials let another computer in, with `bind` private.
    expect((await ask(DEVICES_PATH)).status).toBe(403);
    expect((await ask(JOIN_CODES_PATH, { method: "POST" })).status).toBe(403);
    expect((await ask(JOIN_CODES_PATH, { method: "POST", headers: page })).status).toBe(201);
    // What a start is made of.
    expect((await ask("/api/settings", { method: "PATCH", headers: json })).status).toBe(403);
    expect((await ask("/api/settings", { method: "PATCH", headers: { ...json, ...page } })).status).not.toBe(403);
    // Letting the desktop app in.
    const challenge = createHash("sha256").update("a secret only the app holds").digest("base64url");
    const fields = { challenge, port: "51234", state: "a".repeat(43), computer: "bridge", decision: "allow" };
    const form = { "content-type": "application/x-www-form-urlencoded" };
    const letIn = (headers: Record<string, string>) =>
      ask(
        APP_SIGN_IN_PATH,
        { method: "POST", headers: { ...form, ...headers } },
        new URLSearchParams(fields).toString(),
      );
    expect((await letIn({})).status).toBe(403);
    expect((await letIn(page)).status).toBe(303);
    // Its own work is the owner's as before: the board and MCP.
    expect((await ask("/api/board")).status).toBe(200);
  });

  it("doesn't take another site's request for a page of this server (m8)", async () => {
    const { ask } = localCortex();
    // A link or an image on another site: no Origin on a GET, and Sec-Fetch-Site says where it came from.
    // `same-site` is a page of another port on this computer (another server's), never this one's own.
    for (const site of ["cross-site", "same-site"]) {
      expect([site, (await ask(DEVICES_PATH, { headers: { "sec-fetch-site": site } })).status]).toEqual([site, 403]);
    }
    for (const site of ["same-origin", "none"]) {
      expect([site, (await ask(DEVICES_PATH, { headers: { "sec-fetch-site": site } })).status]).toEqual([site, 200]);
    }
  });

  it("takes the browser's way back from GitHub, a navigation from another site, to the GitHub App's two returns (R3)", async () => {
    const github = createFakeGithubApp();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const h = createTestHarness({ role: "cortex", signIn: LOCAL_SIGN_IN, integrations: { githubFetch: github.fetch } });
    const ask = (path: string, headers: Record<string, string>) =>
      h.app.request(
        path,
        { headers: { host: "127.0.0.1:4317", ...headers } },
        { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
      );
    // As the desktop app opens it in the browser: an address the owner might have typed.
    const start = await connectForm(await ask(GITHUB_APP_CONNECT_PATH, { "sec-fetch-site": "none" }));
    const state = new URLSearchParams(new URL(start.action).search).get("state")!;
    const fromGithub = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    const query = new URLSearchParams({ code: github.issueCode(), state }).toString();
    const back = await ask(`${GITHUB_APP_PATH}/callback?${query}`, fromGithub);
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toBe(`https://github.com/apps/${github.app.slug}/installations/new`);
    const installed = await ask(`${GITHUB_APP_PATH}/installed?installation_id=1&setup_action=install`, fromGithub);
    expect(installed.headers.get("location")).toContain("github=installed");
    // The rest of the GitHub App's routes stay a page's of this server.
    expect((await ask(GITHUB_APP_PATH, fromGithub)).status).toBe(403);
    expect((await ask(GITHUB_APP_CONNECT_PATH, fromGithub)).status).toBe(403);
    // An agent on this computer is no browser.
    expect((await ask(GITHUB_APP_CONNECT_PATH, {})).status).toBe(403);
  });

  it("lets a program on this computer approve a machine's task, as the owner (m6: #E8's decision, ADR 0046)", async () => {
    const { h, ask } = localCortex();
    const { device } = h.services.devices.add({ kind: "runner", name: "vm" });
    const vm = h.services.fleet.add({
      instanceId: crypto.randomUUID(),
      name: "vm",
      routes: [{ kind: "socket", deviceId: device.id }],
    });
    const project = h.services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const task = asRequester(h.services.machineTrust.requester(h.services.fleet.get(vm.id)), () =>
      h.services.tasks.create({ projectId: project.id, title: "From an email", plan, status: "backlog" }),
    );
    const gate = h.services.tasks.summary(task.id).gate!;
    expect(gate.needed).toBe(true);
    // As curl sends it: this computer's Host, no Origin, no Sec-Fetch-Site and no credential. Under `local` every caller
    // here is the owner; a page alone would be the browser-only reading, which the owner didn't choose.
    const res = await ask(
      `/api/tasks/${task.id}/move`,
      { method: "POST", headers: { "content-type": "application/json" } },
      JSON.stringify({ status: "planned", approving: gate.version }),
    );
    expect(res.status).toBe(200);
    expect(h.services.tasks.summary(task.id).gate).toMatchObject({ needed: false, approval: { how: "planned" } });
  });

  it("holds this computer to the localhost guard's checks: its own Host and Origin, and no proxy's headers", async () => {
    const { ask } = localCortex();
    expect((await ask("/api/board", { headers: { host: "evil.example.com:4317" } })).status).toBe(403);
    expect((await ask("/api/board", { headers: { host: "localhost.evil.example.com" } })).status).toBe(403);
    expect((await ask("/api/board", { headers: { host: "localhost:9999" } })).status).toBe(403);
    expect((await ask("/api/board", { method: "POST", headers: { origin: "https://evil.example.com" } })).status).toBe(
      403,
    );
    expect((await ask("/api/board", { method: "POST", headers: { origin: "http://localhost:9999" } })).status).toBe(
      403,
    );
    // The localhost guard's names for this computer, at this server's port, as on a board.
    for (const name of ["localhost", "[::1]"]) {
      const headers = { host: `${name}:4317`, origin: `http://${name}:4317` };
      expect([name, (await ask("/api/board", { headers })).status]).toEqual([name, 200]);
    }
    for (const header of ["x-forwarded-for", "x-real-ip", "forwarded", "x-forwarded-host"]) {
      expect([header, (await ask("/api/board", { headers: { [header]: "203.0.113.7" } })).status]).toEqual([
        header,
        403,
      ]);
    }
  });

  it("answers the Vite dev server's port on this computer too, as the localhost guard did, and no other", async () => {
    const { ask } = localCortex();
    // What Vite's proxy passes on: the page's Host, and its Origin with a write (the harness's webPort is 5317).
    for (const name of ["127.0.0.1", "localhost"]) {
      const vite = { host: `${name}:5317`, origin: `http://${name}:5317` };
      expect([name, (await ask("/api/board", { headers: { host: vite.host } })).status]).toEqual([name, 200]);
      const write = await ask(
        "/api/settings",
        { method: "PATCH", headers: { ...vite, "content-type": "application/json" } },
        "{}",
      );
      expect([name, write.status]).toEqual([name, 200]);
    }
    // Through it, a page from anywhere else is still refused.
    for (const origin of ["https://evil.example.com", "http://evil.example.com:5317", "http://127.0.0.1:5318"]) {
      const headers = { host: "127.0.0.1:5317", origin };
      expect([origin, (await ask("/api/board", { method: "POST", headers })).status]).toEqual([origin, 403]);
    }
    expect((await ask("/api/board", { headers: { host: "evil.example.com:5317" } })).status).toBe(403);
  });

  it("never lets another computer in by Vite's port", async () => {
    const { h, ask } = localCortex("private");
    const headers = {
      host: "127.0.0.1:5317",
      origin: "http://127.0.0.1:5317",
      authorization: `Bearer ${h.credential}`,
    };
    expect((await ask("/api/board", { peer: "100.64.0.9", method: "POST", headers })).status).toBe(403);
    const { authorization: _, ...without } = headers;
    expect((await ask("/api/board", { peer: "100.64.0.9", headers: without })).status).toBe(403);
  });

  it("still checks a credential that comes along: a runner's opens the machine API alone", async () => {
    const { h, ask } = localCortex();
    const { device, token } = h.services.devices.add({ kind: "runner", name: "engine" });
    const authorization = `Bearer ${token}`;
    const session = await ask(SESSION_PATH, { headers: { authorization } });
    expect(await session.json()).toMatchObject({ device: { id: device.id }, owner: false, local: false });
    expect((await ask("/api/board", { headers: { authorization } })).status).toBe(403);
    expect((await ask("/api/board", { headers: { authorization: "Bearer nonsense" } })).status).toBe(401);
  });

  it("asks another computer on the network for a device's credential, and tells a browser there what would let it in", async () => {
    const { h, ask } = localCortex("private");
    const peer = "100.64.0.9";
    const elsewhere = { host: "engine.tailnet.ts.net:4317" };
    const page = await ask("/", { peer, headers: { ...elsewhere, accept: "text/html" } });
    expect(page.status).toBe(403);
    expect(await page.text()).toContain("SIGN_IN=passkey, tailscale, oidc or workos");
    // So the web app has the page to make and revoke those on.
    expect(await (await ask(SESSION_PATH)).json()).toMatchObject({ signIn: "local", network: true });
    expect((await ask("/api/board", { peer, headers: elsewhere })).status).toBe(403);
    expect((await ask("/mcp", { peer, method: "POST", headers: elsewhere })).status).toBe(403);
    // A machine joins with a code from anywhere it reaches the server, by any name.
    expect((await ask("/fleet/join", { peer, headers: elsewhere })).status).toBe(200);
    // An agent there with a credential gets what its credential opens.
    expect(
      (await ask("/api/board", { peer, headers: { ...elsewhere, authorization: `Bearer ${h.credential}` } })).status,
    ).toBe(200);
    const runner = h.services.devices.add({ kind: "runner", name: "engine" }).token;
    expect(
      (await ask(SESSION_PATH, { peer, headers: { ...elsewhere, authorization: `Bearer ${runner}` } })).status,
    ).toBe(200);
    // A page of another computer is never ours, credential or not.
    const fromPage = {
      ...elsewhere,
      origin: "http://engine.tailnet.ts.net:4317",
      authorization: `Bearer ${h.credential}`,
    };
    expect((await ask("/api/board", { peer, method: "POST", headers: fromPage })).status).toBe(403);
    // Nobody from the internet, whatever it holds.
    expect(
      (await ask("/api/board", { peer: "203.0.113.7", headers: { authorization: `Bearer ${h.credential}` } })).status,
    ).toBe(403);
  });

  it("lets a machine join and connect through a proxy in front of this computer, and nothing else through it", async () => {
    const { h, ask } = localCortex();
    // What Caddy or `tailscale serve` sends on: its own name, and the client it forwards.
    const proxied = { host: "board.example.com", "x-forwarded-for": "203.0.113.7", "x-forwarded-proto": "https" };
    expect((await ask(FLEET_JOIN_PATH, { headers: proxied })).status).toBe(200);
    const runner = h.services.devices.add({ kind: "runner", name: "engine" }).token;
    const connect = await ask(FLEET_CONNECT_PATH, { headers: { ...proxied, authorization: `Bearer ${runner}` } });
    expect(connect.status).toBe(200);
    // Only a machine's credential, and never a browser, a page of this server's own included.
    expect((await ask(FLEET_CONNECT_PATH, { headers: proxied })).status).toBe(401);
    expect(
      (await ask(FLEET_CONNECT_PATH, { headers: { ...proxied, authorization: `Bearer ${h.credential}` } })).status,
    ).toBe(401);
    const page = { ...proxied, origin: "https://board.example.com" };
    expect((await ask(FLEET_JOIN_PATH, { method: "POST", headers: page })).status).toBe(403);
    expect((await ask(FLEET_JOIN_PATH, { method: "POST", headers: { origin: "http://127.0.0.1:4317" } })).status).toBe(
      403,
    );
    // The files of the commands its agents run come the same way. Nobody else's do.
    const file = `${COMMANDS_PATH}/abcd2345/file`;
    const other = h.services.devices.add({ kind: "client", name: "laptop" }).token;
    const withKey = (token: string) => ({ ...proxied, authorization: `Bearer ${token}` });
    expect((await ask(file, { headers: withKey(runner) })).status).toBe(404);
    const started = await ask(
      COMMAND_FILES_PATH,
      { method: "POST", headers: { ...withKey(runner), "content-type": "application/json" } },
      JSON.stringify({ bytes: 2, name: "x.boards" }),
    );
    expect(started.status).not.toBe(403);
    for (const headers of [proxied, withKey(other), withKey("wrong"), { ...withKey(runner), origin: page.origin }]) {
      expect((await ask(file, { headers })).status).toBe(403);
    }
    expect((await ask(COMMANDS_PATH, { method: "POST", headers: withKey(runner) })).status).toBe(403);
    // The board itself stays this computer's alone.
    for (const path of ["/api/board", "/mcp", SESSION_PATH, JOIN_CODES_PATH]) {
      expect([path, (await ask(path, { headers: proxied })).status]).toEqual([path, 403]);
    }
  });

  it("keeps a live update open for the owner on this computer", async () => {
    const { ask } = localCortex();
    const res = await ask("/events");
    expect(res.status).toBe(200);
    await res.body?.cancel();
  });
});

describe("live updates of a cloud server", () => {
  it("end for a device that was revoked, before anything more is sent", async () => {
    const h = createTestHarness({ role: "cortex" });
    const { device, token } = h.services.devices.add({ kind: "client", name: "laptop" });
    const res = await h.request("/events", { headers: { authorization: `Bearer ${token}` } });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toContain("ready");
    h.bus.publish({ type: "fleet.changed" } satisfies BoardEvent);
    expect((await reader.read()).value).toContain("fleet.changed");
    h.services.devices.revoke(device.id);
    h.bus.publish({ type: "fleet.changed" } satisfies BoardEvent);
    expect((await reader.read()).done).toBe(true);
  });
});

describe("a runner", () => {
  it("has no sign-in and the localhost guard, and hands out no credentials", async () => {
    const h = createTestHarness({ role: "runner" });
    expect((await h.request("/api/board")).status).toBe(200);
    expect((await h.request("/api/board", { headers: { host: "board.example.com" } })).status).toBe(403);
    for (const path of [SIGN_IN_PAGE_PATH, SESSION_PATH]) {
      expect([path, (await h.request(path)).status]).toEqual([path, 404]);
    }
    // Devices are a Cortex's, for the machines that connect to it (ADR 0027).
    expect((await h.request(DEVICES_PATH)).status).toBe(404);
    expect((await h.request(DEVICES_PATH, { headers: { host: "board.example.com" } })).status).toBe(403);
  });
});
