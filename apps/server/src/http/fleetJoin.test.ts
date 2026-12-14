import { randomUUID } from "node:crypto";
import {
  BRAND,
  FLEET_CONNECT_PATH,
  FLEET_JOIN_PATH,
  JOIN_CODES_PATH,
  type JoinCodeStatus,
  type JoinResult,
  type NewJoinCode,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { JOIN_CODE_TTL_MS } from "../services/joinCodes.ts";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser } from "../test/signIn.ts";

// Joining with a short code over http (ADR 0031). What follows once the machine connects is in
// integrations/fleet/join.test.ts.

const LAN = "192.168.1.30";
const REFUSED = "That code is wrong, already used or expired. Make a new one on the board.";

function setup(config: Parameters<typeof createTestHarness>[0] = { bind: "private" }) {
  let now = new Date("2026-01-01T00:00:00.000Z");
  const h = createTestHarness({ ...config, integrations: { now: () => now } });
  const local = (path: string, init: RequestInit = {}) =>
    h.app.request(
      path,
      { ...init, headers: { host: "127.0.0.1:4317", ...(init.headers as Record<string, string>) } },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
  return {
    h,
    local,
    advance: (ms: number) => (now = new Date(now.getTime() + ms)),
    make: async () => (await (await local(JOIN_CODES_PATH, { method: "POST" })).json()) as NewJoinCode,
    follow: async (id: string) => (await (await local(`${JOIN_CODES_PATH}/${id}`)).json()) as JoinCodeStatus,
    /** A machine on the network, which has nothing but a code. */
    join: (code: unknown, { name = "engine", instanceId = randomUUID(), peer = LAN, headers = {} } = {}) =>
      h.app.request(
        FLEET_JOIN_PATH,
        {
          method: "POST",
          headers: { host: "board.local:4317", "content-type": "application/json", ...headers },
          body: JSON.stringify({ code, machine: { instanceId, name } }),
        },
        { incoming: { socket: { remoteAddress: peer } } },
      ),
  };
}
const messageOf = async (res: Response) => ((await res.json()) as { error: { message: string } }).error.message;

describe("a join code", () => {
  it("is swapped once for a credential that opens the connection, and is kept nowhere", async () => {
    const { h, local, make, join, follow } = setup();
    const made = await local(JOIN_CODES_PATH, { method: "POST" });
    expect(made.headers.get("cache-control")).toBe("no-store");
    const { id, code } = (await made.json()) as NewJoinCode;
    expect(code).toMatch(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    expect(await follow(id)).toMatchObject({ state: "waiting", machine: null });
    expect(JSON.stringify(await follow(id))).not.toContain(code);

    // As somebody types it.
    const res = await join(` ${code.toLowerCase().replace("-", " ")} `);
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { token, board, name } = (await res.json()) as JoinResult;
    expect({ board: board.instanceId, name }).toEqual({ board: h.instanceId, name: "engine" });
    const connect = await h.request(FLEET_CONNECT_PATH, { headers: { authorization: `Bearer ${token}` } });
    expect(connect.status).toBe(200);
    expect(await follow(id)).toMatchObject({ state: "taken", machine: { name: "engine", id: null, again: false } });

    expect(await messageOf(await join(code))).toBe(REFUSED);
    // Nothing to cancel any more: the machine that has it keeps it.
    await local(`${JOIN_CODES_PATH}/${id}`, { method: "DELETE" });
    expect((await follow(id)).state).toBe("taken");
    expect((await make()).code).not.toBe(code);
  });

  it("says the same of a code that is wrong, expired, cancelled or not there at all", async () => {
    const { local, make, join, follow, advance } = setup();
    expect(await messageOf(await join("K7P4-9QXM"))).toBe(REFUSED);

    const late = await make();
    advance(JOIN_CODE_TTL_MS);
    expect(await messageOf(await join(late.code))).toBe(REFUSED);
    expect((await follow(late.id)).state).toBe("expired");

    const cancelled = await make();
    expect((await local(`${JOIN_CODES_PATH}/${cancelled.id}`, { method: "DELETE" })).status).toBe(204);
    expect(await messageOf(await join(cancelled.code))).toBe(REFUSED);
    expect((await follow(cancelled.id)).state).toBe("cancelled");

    const [first, second] = [await make(), await make()];
    expect(await messageOf(await join(first.code))).toBe(REFUSED);
    expect((await follow(first.id)).state).toBe("cancelled");
    expect((await join(second.code)).status).toBe(201);
    expect((await local(`${JOIN_CODES_PATH}/unknown`)).status).toBe(404);
  });

  it("goes to one of two machines that send it at once", async () => {
    const { h, make, join } = setup();
    const { code } = await make();
    const answers = await Promise.all([join(code, { name: "engine" }), join(code, { name: "laptop" })]);
    expect(answers.map((r) => r.status).toSorted((a, b) => a - b)).toEqual([201, 400]);
    expect(h.services.devices.list()).toHaveLength(1);
  });

  it("can't be guessed at: ten wrong ones a minute from an address, and others can still join", async () => {
    const { make, join, advance } = setup();
    const { code } = await make();
    for (let i = 0; i < 10; i++) expect(await messageOf(await join(`WRNG-${i}`))).toBe(REFUSED);
    expect(await messageOf(await join(code))).toContain("Too many wrong codes");
    expect((await join(code, { peer: "192.168.1.31" })).status).toBe(201);
    const next = await make();
    advance(61_000);
    expect((await join(next.code)).status).toBe(201);
  });

  it("isn't spent on a machine the board already reaches itself", async () => {
    const { h, make, join } = setup();
    const instanceId = randomUUID();
    const machine = h.services.fleet.add({
      instanceId,
      name: "engine",
      routes: [{ kind: "ssh", target: "engine", port: null, remotePort: 4318 }],
    });
    const { code } = await make();
    const refused = await join(code, { instanceId });
    expect(refused.status).toBe(409);
    expect(await messageOf(refused)).toContain("already reaches this machine itself, as engine");
    h.services.fleet.remove(machine.id);
    expect((await join(code, { instanceId })).status).toBe(201);
  });

  it("gives a machine the name it has, with a number when the board has a machine of that name", async () => {
    const { h, make, join } = setup();
    for (const name of ["Engine", "engine 2"]) {
      h.services.fleet.add({ instanceId: randomUUID(), name, routes: [{ kind: "socket", deviceId: name }] });
    }
    expect(((await (await join((await make()).code)).json()) as JoinResult).name).toBe("engine 3");
    const long = await join((await make()).code, { name: "x".repeat(80) });
    expect(((await long.json()) as JoinResult).name).toBe("x".repeat(80));
  });
});

describe("the path a machine joins at", () => {
  it("says which board this is, and nothing else, to a machine without a code", async () => {
    const { h } = setup();
    const res = await h.app.request(
      FLEET_JOIN_PATH,
      { headers: { host: "board.local:4317" } },
      { incoming: { socket: { remoteAddress: LAN } } },
    );
    expect(await res.json()).toEqual({
      id: BRAND.id,
      instanceId: h.instanceId,
      protocolVersion: expect.any(Number),
    });
  });

  it.each(["board", "cortex"] as const)("never answers a web page on a %s, its own included", async (role) => {
    const { h, make, join } = setup(role === "cortex" ? { role } : {});
    const peer = "127.0.0.1";
    const code = role === "cortex" ? h.services.joinCodes.create().code : (await make()).code;
    const host = "127.0.0.1:4317";
    for (const origin of ["http://127.0.0.1:4317", "https://evil.example", "null"]) {
      expect((await join(code, { peer, headers: { host, origin } })).status).toBe(403);
      expect((await h.request(FLEET_JOIN_PATH, { headers: { origin } })).status).toBe(403);
    }
    expect((await join(code, { peer, headers: { host } })).status).toBe(201);
  });

  it("takes a small body of the right shape only", async () => {
    const { join } = setup();
    expect((await join("x".repeat(5_000))).status).toBe(413);
    expect((await join(12345678)).status).toBe(400);
    const noId = "not-an-id-at-all" satisfies `${string}-${string}-${string}-${string}-${string}`;
    expect((await join("K7P4-9QXM", { instanceId: noId })).status).toBe(400);
  });

  it("isn't a runner's", async () => {
    const { h } = setup({ role: "runner" });
    expect((await h.request(FLEET_JOIN_PATH)).status).toBe(401);
    expect((await h.request(JOIN_CODES_PATH, { method: "POST" })).status).toBe(404);
  });
});

describe("who may make a join code", () => {
  it("is the owner's browser on a cloud server: no agent, assistant or machine", async () => {
    const h = createTestHarness({ role: "cortex" });
    const browser = await signInBrowser(h);
    const made = await browser.request(JOIN_CODES_PATH, { method: "POST" });
    expect(made.status).toBe(201);
    const { id } = (await made.json()) as NewJoinCode;
    for (const kind of ["client", "connector", "runner"] as const) {
      const { token } = h.services.devices.add({ kind, name: kind });
      const as = (method: string, path: string) =>
        h.request(path, { method, headers: { authorization: `Bearer ${token}` } });
      expect([kind, (await as("POST", JOIN_CODES_PATH)).status]).toEqual([kind, 403]);
      expect([kind, (await as("GET", `${JOIN_CODES_PATH}/${id}`)).status]).toEqual([kind, 403]);
      expect([kind, (await as("DELETE", `${JOIN_CODES_PATH}/${id}`)).status]).toEqual([kind, 403]);
    }
    const body = JSON.stringify({ machineId: "b", instanceId: h.instanceId });
    const { token } = h.services.devices.add({ kind: "client", name: "agent" });
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    expect((await h.request("/api/fleet/a/replace", { method: "POST", headers, body })).status).toBe(403);
    expect((await browser.request("/api/fleet/a/replace", { method: "POST", json: JSON.parse(body) })).status).toBe(
      404,
    );
    expect(h.services.joinCodes.get(id).state).toBe("waiting");
    expect((await browser.request(`${JOIN_CODES_PATH}/${id}`)).status).toBe(200);
    expect((await browser.request(`${JOIN_CODES_PATH}/${id}`, { method: "DELETE" })).status).toBe(204);
  });

  it("is this computer on a board, whatever another one sends", async () => {
    const { h } = setup();
    const { token } = h.services.devices.add({ kind: "runner", name: "engine" });
    const res = await h.app.request(
      JOIN_CODES_PATH,
      { method: "POST", headers: { host: "127.0.0.1:4317", authorization: `Bearer ${token}` } },
      { incoming: { socket: { remoteAddress: LAN } } },
    );
    expect(res.status).toBe(403);
  });
});
