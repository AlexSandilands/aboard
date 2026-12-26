import { randomUUID } from "node:crypto";
import {
  DEVICES_PATH,
  MACHINE_PROTOCOL_VERSION,
  SESSION_PATH,
  SIGN_IN_PAGE_PATH,
  SIGN_IN_PATH,
  SIGN_OUT_OTHERS_PATH,
  SIGN_OUT_PATH,
  type DeviceList,
  type MachineDescriptor,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser, testBrowser } from "../test/signIn.ts";
import type { RedirectSignIn } from "../integrations/signIn/types.ts";
import { createApp } from "../app.ts";
import { STAND_IN_OWNER, type SignInConfig } from "../signInConfig.ts";
import { safeReturnTo } from "./routes/auth.ts";

const cloud = (options: Parameters<typeof createTestHarness>[0] = {}) =>
  createTestHarness({ role: "cortex", ...options });

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("signing in to a cloud server", () => {
  it("gives the owner's browser a credential in a cookie no script or other site can read", async () => {
    const h = cloud();
    const browser = testBrowser(h);
    const res = await browser.request(await browser.callback("owner", "/?task=42"), {
      headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0" },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://127.0.0.1:4317/?task=42");
    const cookie = res.headers.getSetCookie().find((line) => line.includes("-session="))!;
    expect(cookie).toMatch(/^__Host-/);
    for (const attribute of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Expires="]) {
      expect(cookie).toContain(attribute);
    }
    expect(cookie).not.toContain("Domain=");

    const session = await (await browser.request(SESSION_PATH)).json();
    expect(session).toMatchObject({ owner: true, device: { kind: "browser", name: "Firefox on Linux" } });
    expect((await browser.request("/api/board")).status).toBe(200);
  });

  it("asks on a page of its own first, which keeps the way back and is skipped once signed in", async () => {
    const h = cloud();
    const page = `${SIGN_IN_PAGE_PATH}?returnTo=${encodeURIComponent("/?task=42")}`;
    const asked = await testBrowser(h).request(page);
    expect(asked.status).toBe(200);
    expect(await asked.text()).toContain(`${SIGN_IN_PATH}?returnTo=%2F%3Ftask%3D42`);
    // Nothing about the board is told to someone who isn't signed in, nor where else a link would send them.
    const elsewhere = await testBrowser(h).request(`${SIGN_IN_PAGE_PATH}?returnTo=https://evil.example/`);
    expect(await elsewhere.text()).not.toContain("evil.example");

    const browser = await signInBrowser(h);
    const again = await browser.request(page);
    expect(again.status).toBe(302);
    expect(new URL(again.headers.get("location")!, "http://127.0.0.1:4317").href).toBe(
      "http://127.0.0.1:4317/?task=42",
    );
  });

  it("lets nobody else in, and not the owner's address until it is verified", async () => {
    const h = cloud();
    for (const account of ["stranger", "unverified"] as const) {
      const browser = testBrowser(h);
      const res = await browser.request(await browser.callback(account));
      expect(res.status).toBe(403);
      // No address, whoever's; the page's own CSS has an `@media`.
      expect((await res.text()).replace(/<style>.*?<\/style>/s, "")).not.toContain("@");
      expect(browser.cookies.size).toBe(0);
      expect((await browser.request("/api/board")).status).toBe(401);
    }
    expect(h.services.devices.list().filter((d) => d.kind === "browser")).toEqual([]);
  });

  it("takes the way back once, in the browser that set out", async () => {
    const h = cloud();
    const victim = testBrowser(h);
    const attacker = testBrowser(h);
    const link = await attacker.callback();
    expect((await victim.request(link)).status).toBe(400);
    // With a sign-in of its own under way, the state is still someone else's.
    await victim.callback();
    expect((await victim.request(link)).status).toBe(400);
    expect((await attacker.request(link)).status).toBe(302);
    expect((await attacker.request(link)).status).toBe(400);
  });

  it("says a cancelled sign-in didn't finish, without repeating what the link says", async () => {
    const browser = testBrowser(cloud());
    const link = new URL(await browser.callback(), "http://127.0.0.1:4317");
    const state = link.searchParams.get("state")!;
    const res = await browser.request(
      `/auth/callback?state=${state}&error=access_denied&error_description=%3Cscript%3Ecall+this+number`,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("call this number");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("stops asking the sign-in service for an address that keeps failing", async () => {
    const exchange = vi.fn<RedirectSignIn["exchange"]>(() =>
      Promise.reject(new Error("WorkOS answered 400 (invalid_grant)")),
    );
    const h = cloud({
      integrations: {
        signInProvider: {
          kind: "redirect",
          authorizationUrl: ({ state }) => `https://sign-in.example/?state=${state}`,
          exchange,
        },
      },
    });
    const browser = testBrowser(h);
    const attempt = async () => {
      const started = await browser.request(SIGN_IN_PATH);
      const state = new URL(started.headers.get("location")!).searchParams.get("state")!;
      return (await browser.request(`/auth/callback?state=${state}&code=guess`)).status;
    };
    for (let i = 0; i < 10; i++) expect(await attempt()).toBe(502);
    expect(await attempt()).toBe(429);
    expect(exchange).toHaveBeenCalledTimes(10);
  });

  it("counts tries made at once, and none that went well", async () => {
    let answer: (() => void) | undefined;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const exchange = vi.fn<RedirectSignIn["exchange"]>(async ({ code }) => {
      if (code === "good") return { email: STAND_IN_OWNER, emailVerified: true };
      await answered;
      throw new Error("WorkOS answered 400 (invalid_grant)");
    });
    const h = cloud({
      integrations: {
        signInProvider: {
          kind: "redirect",
          authorizationUrl: ({ state }) => `https://sign-in.example/?state=${state}`,
          exchange,
        },
      },
    });
    const start = async (code: string) => {
      const browser = testBrowser(h);
      const started = await browser.request(SIGN_IN_PATH);
      const state = new URL(started.headers.get("location")!).searchParams.get("state")!;
      return () => browser.request(`/auth/callback?state=${state}&code=${code}`).then((res) => res.status);
    };
    for (let i = 0; i < 12; i++) expect(await (await start("good"))()).toBe(302);
    exchange.mockClear();

    const tries = await Promise.all(Array.from({ length: 30 }, () => start("guess")));
    const statuses = Promise.all(tries.map((callback) => callback()));
    await vi.waitFor(() => expect(exchange).toHaveBeenCalledTimes(10));
    answer!();
    const counted = (await statuses).toSorted((a, b) => a - b);
    expect(counted).toEqual([...Array<number>(20).fill(429), ...Array<number>(10).fill(502)]);
    expect(exchange).toHaveBeenCalledTimes(10);
  });

  it("signs out the last owner's browsers when another owner is named", async () => {
    const signIn = (ownerEmail: string): SignInConfig => ({
      provider: { kind: "stand-in" },
      ownerEmail,
      origin: null,
      cookieSecret: "a cookie secret that only tests use",
    });
    const h = cloud({ signIn: signIn(STAND_IN_OWNER) });
    const browser = await signInBrowser(h);
    const restartedAs = (ownerEmail: string) => {
      const app = createApp({ ...h, config: { ...h.config, signIn: signIn(ownerEmail) } });
      const again = testBrowser({ app });
      for (const [name, value] of browser.cookies) again.cookies.set(name, value);
      return again.request("/api/board").then((res) => res.status);
    };
    expect(await restartedAs(STAND_IN_OWNER)).toBe(200);
    expect(await restartedAs("someone.else@example.com")).toBe(401);
  });

  it("replaces a browser's credential when it signs in again, and keeps its name", async () => {
    const h = cloud();
    const browser = await signInBrowser(h);
    const before = new Map(browser.cookies);
    const first = h.services.devices.list().find((d) => d.kind === "browser");
    h.services.devices.rename(first!.id, "Desk");
    expect((await browser.request(await browser.callback())).status).toBe(302);
    const browsers = h.services.devices.list().filter((d) => d.kind === "browser");
    expect(browsers).toMatchObject([{ name: "Desk" }]);
    expect(browsers[0]!.id).not.toBe(first!.id);
    const stolen = testBrowser(h);
    for (const [name, value] of before) stolen.cookies.set(name, value);
    expect((await stolen.request("/api/board")).status).toBe(401);
  });

  it("signs out for good, so a copy of the cookie is worth nothing", async () => {
    const h = cloud();
    const browser = await signInBrowser(h);
    const copy = testBrowser(h);
    for (const [name, value] of browser.cookies) copy.cookies.set(name, value);
    expect((await copy.request("/api/board")).status).toBe(200);
    expect((await copy.request(SIGN_OUT_PATH, { method: "POST", origin: "https://evil.example" })).status).toBe(403);
    expect((await browser.request(SIGN_OUT_PATH, { method: "POST" })).status).toBe(303);
    expect(browser.cookies.size).toBe(0);
    expect((await copy.request("/api/board")).status).toBe(401);
  });

  it("refuses a cookie it did not sign", async () => {
    const h = cloud();
    const browser = await signInBrowser(h);
    const [name, value] = [...browser.cookies][0]!;
    browser.cookies.set(name, value.replace(/.{6}$/, "AAAAAA"));
    expect((await browser.request("/api/board")).status).toBe(401);
  });

  it("only returns to a page of its own", () => {
    const origin = "https://board.example.com";
    expect(safeReturnTo("/?task=42#plan", origin)).toBe("/?task=42#plan");
    for (const elsewhere of [
      undefined,
      "",
      "https://evil.example",
      "//evil.example",
      "/\\evil.example",
      "javascript:x",
    ]) {
      expect(safeReturnTo(elsewhere, origin)).toBe("/");
    }
    // Sent after the origin, so it stays a path of ours.
    expect(safeReturnTo("/.//evil.example", origin)).toBe("//evil.example");
  });

  it("drops a way back that would make the cookie too long for a browser", async () => {
    const browser = testBrowser(cloud());
    const cookieLength = async (returnTo: string) => {
      const res = await browser.request(`${SIGN_IN_PATH}?${new URLSearchParams({ returnTo }).toString()}`);
      return res.headers.getSetCookie()[0]!.length;
    };
    const origin = "https://board.example.com";
    for (const character of ["a", "é", "試", "%"]) {
      const lengths = Array.from({ length: 40 }, (_, i) => `/?q=${character.repeat((i + 1) * 100)}`);
      for (const returnTo of lengths) expect(await cookieLength(returnTo)).toBeLessThan(4096);
      expect(safeReturnTo(lengths[0], origin)).not.toBe("/");
      expect(safeReturnTo(lengths.at(-1), origin)).toBe("/");
    }
  });

  it("keeps that path on its own address when it sends the browser back", async () => {
    const browser = testBrowser(cloud());
    const res = await browser.request(await browser.callback("owner", "/.//evil.example"));
    expect(new URL(res.headers.get("location")!).host).toBe("127.0.0.1:4317");
  });
});

describe("the owner's devices", () => {
  it("are added, listed, renamed and revoked from a signed-in browser", async () => {
    const h = cloud();
    const browser = await signInBrowser(h);
    const added = await browser.request(DEVICES_PATH, { method: "POST", json: { kind: "client", name: " Laptop " } });
    expect(added.status).toBe(201);
    expect(added.headers.get("cache-control")).toBe("no-store");
    const { device, token } = (await added.json()) as { device: { id: string }; token: string };
    expect(device).toMatchObject({ kind: "client", name: "Laptop", expiresAt: expect.any(String) });
    const asLaptop = () => h.request("/api/board", { headers: { authorization: `Bearer ${token}` } });
    expect((await asLaptop()).status).toBe(200);
    expect(h.services.devices.list().find((d) => d.id === device.id)?.expiresAt).toBeNull();

    const renamed = await browser.request(`${DEVICES_PATH}/${device.id}`, { method: "PATCH", json: { name: "Desk" } });
    expect(await renamed.json()).toMatchObject({ name: "Desk" });
    const list = (await (await browser.request(DEVICES_PATH)).json()) as DeviceList;
    expect(list.devices.map((d) => d.name)).toContain("Desk");
    expect(list.devices.find((d) => d.id === list.current)?.kind).toBe("browser");
    expect(JSON.stringify(list)).not.toMatch(/secret|hash/i);

    expect((await browser.request(`${DEVICES_PATH}/${device.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await asLaptop()).status).toBe(401);
    expect((await browser.request(`${DEVICES_PATH}/${device.id}`, { method: "DELETE" })).status).toBe(404);
  });

  it("sign out in one go: every other browser, and no agent or machine", async () => {
    const h = cloud();
    const [here, there, elsewhere] = [await signInBrowser(h), await signInBrowser(h), await signInBrowser(h)];
    const programs = (["client", "connector", "runner"] as const).map((kind) =>
      h.services.devices.add({ kind, name: kind }),
    );
    const live = await there.request("/events");
    const reader = live.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toContain("ready");

    const res = await here.request(SIGN_OUT_OTHERS_PATH, { method: "POST" });
    expect(await res.json()).toEqual({ signedOut: 2 });
    h.bus.publish({ type: "fleet.changed" });
    expect((await reader.read()).done).toBe(true);
    expect((await here.request("/api/board")).status).toBe(200);
    for (const browser of [there, elsewhere]) expect((await browser.request("/api/board")).status).toBe(401);
    for (const { token } of programs) expect(h.services.devices.verify(token)).not.toBeNull();
    // Nobody left to sign out, and another site can't ask for it.
    expect(await (await here.request(SIGN_OUT_OTHERS_PATH, { method: "POST" })).json()).toEqual({ signedOut: 0 });
    const forged = await here.request(SIGN_OUT_OTHERS_PATH, { method: "POST", origin: "https://evil.example" });
    expect(forged.status).toBe(403);
  });

  it("show a machine as the Fleet has it, and a credential no machine joined with by itself", async () => {
    const h = cloud();
    const browser = await signInBrowser(h);
    const { device } = h.services.devices.add({ kind: "runner", name: "engine" });
    h.services.devices.add({ kind: "runner", name: "spare" });
    const descriptor = { instanceId: randomUUID(), name: "engine", protocolVersion: MACHINE_PROTOCOL_VERSION };
    h.integrations.fleet.joined(device, descriptor as MachineDescriptor);
    const machine = h.services.fleet.byInstance(descriptor.instanceId)!;
    h.services.fleet.update(machine.id, { name: "Big engine" });
    h.services.fleet.seen(machine.id);

    const { devices } = (await (await browser.request(DEVICES_PATH)).json()) as DeviceList;
    expect(devices.filter((d) => d.kind === "runner")).toMatchObject([
      {
        name: "engine",
        expiresAt: null,
        machine: { id: machine.id, name: "Big engine", online: false, lastSeenAt: expect.any(String) },
      },
      { name: "spare", expiresAt: expect.any(String), machine: null },
    ]);
    expect(devices.find((d) => d.kind === "browser")?.machine).toBeNull();
  });

  it("can't be added as a browser, or without a name", async () => {
    const browser = await signInBrowser(cloud());
    for (const json of [{ kind: "browser", name: "x" }, { kind: "client", name: "  " }, { kind: "client" }]) {
      expect((await browser.request(DEVICES_PATH, { method: "POST", json })).status).toBe(400);
    }
  });

  // An app, an agent and Claude's connector all send a bearer credential; none of them is the owner at a browser.
  it.each(["client", "connector", "runner"] as const)("can't be touched with the credential of a %s", async (kind) => {
    const h = cloud();
    const { device, token } = h.services.devices.add({ kind, name: "program" });
    const ask = (path: string, init: RequestInit & { json?: unknown } = {}) =>
      h.request(path, { ...init, headers: { authorization: `Bearer ${token}` } });
    await signInBrowser(h);
    const before = h.services.devices.list().map(({ id, name }) => [id, name]);
    const tries = [
      ask(DEVICES_PATH),
      ask(DEVICES_PATH, { method: "POST", json: { kind: "client", name: "mine" } }),
      ask(`${DEVICES_PATH}/${device.id}`, { method: "PATCH", json: { name: "mine" } }),
      ask(`${DEVICES_PATH}/${device.id}`, { method: "DELETE" }),
      ask(SIGN_OUT_OTHERS_PATH, { method: "POST" }),
    ];
    for (const attempt of tries) expect((await attempt).status).toBe(403);
    expect(h.services.devices.list().map(({ id, name }) => [id, name])).toEqual(before);
  });

  it("have no MCP tool", async () => {
    const h = cloud();
    const res = await h.request("/mcp", {
      method: "POST",
      headers: { accept: "application/json, text/event-stream" },
      json: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    const { result } = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    expect(result.tools.length).toBeGreaterThan(20);
    expect(result.tools.filter((t) => /device|credential|revoke|sign/i.test(t.name))).toEqual([]);
  });

  it("need the sign-in service for nothing once they are added", async () => {
    const down = () => {
      throw new Error("The sign-in service is down");
    };
    const h = cloud({ integrations: { signInProvider: { kind: "redirect", authorizationUrl: down, exchange: down } } });
    const { token } = h.services.devices.add({ kind: "runner", name: "engine" });
    const headers = { authorization: `Bearer ${token}` };
    expect((await h.request(SESSION_PATH, { headers })).status).toBe(200);
    expect((await h.request("/api/board")).status).toBe(200);
  });
});
