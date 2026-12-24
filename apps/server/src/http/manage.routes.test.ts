import {
  APP_SIGN_IN_PATH,
  AUTHORIZE_PATH,
  CONNECT_CONFIRM_PATH,
  DEVICES_PATH,
  MANAGE_ASK_PATH,
  SESSION_PATH,
  SIGN_OUT_PATH,
  canManagePath,
  manageAskPath,
  type DeviceList,
  type SessionInfo,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authorizeQuery, testMetadata } from "../test/connectApp.ts";
import { createTestHarness } from "../test/harness.ts";
import { OWN_COMPUTER } from "../test/serverConfig.ts";
import { STAND_IN_OWNER } from "../signInConfig.ts";
import { signInBrowser, testBrowser } from "../test/signIn.ts";

// Which of the owner's devices can manage Cortex, asked at every request (ADR 0051). Every route that writes is sorted in
// `publicGuard.test.ts`; here is what the sorting can't show.

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

type Browser = Awaited<ReturnType<typeof signInBrowser>>;

const session = async (b: Browser) => (await (await b.request(SESSION_PATH)).json()) as SessionInfo;
const idOf = async (b: Browser) => (await session(b)).device.id;
const patch = (b: Browser, json: object) => b.request("/api/settings", { method: "PATCH", json }).then((r) => r.status);
const post = (b: Browser, path: string) => b.request(path, { method: "POST" }).then((r) => r.status);

/** A Cortex with the browser that can manage it and one that can't. */
async function two(options: Parameters<typeof createTestHarness>[0] = {}) {
  const h = createTestHarness({ role: "cortex", ...options });
  return { h, manager: await signInBrowser(h), other: await signInBrowser(h) };
}

describe("a device that can't manage Cortex", () => {
  it("reads neither the devices nor what else shows who is let in", async () => {
    const { manager, other } = await two();
    const res = await other.request(DEVICES_PATH);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("This device can't manage Cortex");
    const read = await manager.request(DEVICES_PATH);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ signInAs: STAND_IN_OWNER, signInAt: null });
    // Written oddly, a path is still that path.
    for (const path of [`${DEVICES_PATH}/`, "/api//devices", "/api/%64evices", "/API/devices", "/api/x/../devices"]) {
      expect([path, (await other.request(path)).status]).not.toEqual([path, 200]);
    }
    for (const path of ["/api/board", "/api/settings", "/api/sail", "/api/fleet", "/api/backup"]) {
      expect([path, (await other.request(path)).status]).not.toEqual([path, 403]);
    }
  });

  it("changes the app's settings but not Cortex's, not even beside one it may", async () => {
    const { h, manager, other } = await two();
    expect(await patch(other, { customHandoffs: [] })).toBe(200);
    const closed = [
      { timeZone: "Europe/Paris" },
      { machineName: "x" },
      { backupEnabled: true },
      { backupDir: "/x" },
      { backupRemote: "git@example.com:x.git" },
      { backupIntervalMinutes: 60 },
    ];
    for (const input of closed) {
      expect([input, await patch(other, input)]).toEqual([input, 403]);
      expect([input, await patch(other, { customHandoffs: [], ...input })]).toEqual([input, 403]);
    }
    expect(h.services.settings.get().timeZone).not.toBe("Europe/Paris");
    expect(await patch(manager, { timeZone: "Europe/Paris" })).toBe(200);
  });

  it("pauses and resumes Sail, and changes no automation of it", async () => {
    const { h, other } = await two();
    expect(await post(other, "/api/sail/pause")).toBeLessThan(300);
    expect(h.services.sail.status().paused).toBe(true);
    expect(await post(other, "/api/sail/resume")).toBeLessThan(300);
    expect(h.services.sail.status().paused).toBe(false);
    const on = { method: "PUT", json: { mode: "on" } };
    expect((await other.request("/api/sail/board/start_planned", on)).status).toBe(403);
  });

  it("makes, changes and deletes no recurring rule, which an agent may", async () => {
    const { h, manager, other } = await two();
    const project = h.services.projects.create({ title: "Notes" });
    const schedule = { kind: "weekly" as const, days: [1], time: "09:00" };
    const rules = `/api/projects/${project.id}/recurring`;
    const rule = h.services.recurring.create(project.id, { name: "Weekly", taskTitle: "Check", schedule });
    const at = `/api/recurring/${rule.id}`;
    for (const [method, path, json] of [
      ["POST", rules, { name: "Mine", taskTitle: "Mine", schedule }],
      ["PATCH", at, { taskTitle: "Mine" }],
      ["DELETE", at, {}],
    ] as const) {
      expect([method, (await other.request(path, { method, json })).status]).toEqual([method, 403]);
    }
    expect(h.services.recurring.list(project.id)).toEqual([rule]);
    expect((await h.request(at, { method: "PATCH", json: { taskTitle: "By an agent" } })).status).toBe(200);
    expect((await manager.request(at, { method: "DELETE" })).status).toBeLessThan(300);
    expect(h.services.recurring.list(project.id)).toEqual([]);
  });

  it("answers a change to a skill, but not one to an automation's prompt", async () => {
    const { h, manager, other } = await two();
    const { skills, customAutomations, suggestions, settings } = h.services;
    skills.add({ body: "---\nname: review-loop\n---\n\nReview it twice.\n" });
    settings.update({ reviewSkill: { source: "global", name: "review-loop", path: "~/x/review-loop/SKILL.md" } });
    const custom = customAutomations.create({
      name: "Triage",
      trigger: { kind: "status_change", to: "review" },
      action: { kind: "agent", prompt: "Look at it." },
    });
    const suggest = (target: string) => {
      const { hash, text } = suggestions.read(target);
      const input = { target, baseHash: hash, proposed: `${text}\nThen stop.`, rationale: "x", evidence: [] };
      return suggestions.suggest(input, "agent").suggestion.id;
    };
    const answer = (b: Browser, id: string, how: string) => post(b, `/api/suggestions/${id}/${how}`);
    expect(await answer(other, suggest("skill:review-loop"), "accept")).toBe(200);
    const id = suggest(`automation:${custom.id}`);
    expect(await answer(other, id, "accept")).toBe(403);
    expect(await answer(other, id, "reject")).toBe(403);
    expect(suggestions.get(id).status).toBe("open");
    expect(await answer(manager, id, "accept")).toBe(200);
  });

  it("connects no app: it has to be signed in to Cortex and able to manage it", async () => {
    const { h, manager, other } = await two({ readClientMetadata: testMetadata });
    /** This browser signs in for the app, up to the page that asks. */
    const upToConfirm = async (b: Browser) => {
      const started = await b.request(`${AUTHORIZE_PATH}?${authorizeQuery()}`);
      const url = new URL(started.headers.get("location")!, "http://127.0.0.1:4317");
      const code = `owner.${url.searchParams.get("code_challenge")}`;
      await b.request(
        `/auth/callback?${new URLSearchParams({ state: url.searchParams.get("state")!, code }).toString()}`,
      );
      return b.request(CONNECT_CONFIRM_PATH);
    };
    const decide = (b: Browser, nonce: string, decision: string) =>
      b.request(CONNECT_CONFIRM_PATH, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ nonce, decision }).toString(),
      });
    const nonceIn = (html: string) => /name="nonce" value="([^"]+)"/.exec(html)?.[1];

    const refused = await upToConfirm(other);
    expect(refused.status).toBe(403);
    const text = await refused.text();
    expect(text).toContain("Open Settings");
    expect(nonceIn(text)).toBeUndefined();

    // Signed in for the app alone, which signs the browser in to nothing.
    const stranger = await signInBrowser(h);
    await stranger.request("/auth/sign-out", { method: "POST" });
    stranger.cookies.clear();
    const first = await upToConfirm(stranger);
    expect(first.status).toBe(403);
    expect(await first.text()).toContain("Sign in here first");

    // Taken away between the question and the answer.
    const nonce = nonceIn(await (await upToConfirm(manager)).text())!;
    const [managerId, otherId] = [await idOf(manager), await idOf(other)];
    h.services.devices.setCanManage(otherId, true);
    h.services.devices.setCanManage(managerId, false);
    expect((await decide(manager, nonce, "allow")).status).toBe(403);
    expect(h.services.devices.list().filter((d) => d.kind === "connector")).toEqual([]);
    // The refusal used nothing up: allowed again, the same question is answered.
    h.services.devices.setCanManage(managerId, true);
    expect((await decide(manager, nonce, "allow")).headers.get("location")).toContain("code=");
  });

  it("can let the desktop app sign in, which gets no more than any new device", async () => {
    const { h, manager, other } = await two();
    const link = `${APP_SIGN_IN_PATH}?${new URLSearchParams({ challenge: "x".repeat(43), port: "51234", state: "y".repeat(43), computer: "bridge" }).toString()}`;
    for (const b of [manager, other]) expect((await b.request(link)).status).toBe(200);
    expect(h.services.devices.add({ kind: "browser", name: "app" }).device.canManage).toBe(false);
  });

  it("isn't what an agent is told it is, and no other credential is let further", async () => {
    const { h } = await two();
    for (const kind of ["client", "connector", "runner"] as const) {
      const { token } = h.services.devices.add({ kind, name: kind, inUse: true });
      const headers = { authorization: `Bearer ${token}` };
      for (const [method, path] of [
        ["GET", DEVICES_PATH],
        ["POST", MANAGE_ASK_PATH],
        ["POST", "/api/backup/run"],
        ["PUT", "/api/sail/board/start_planned"],
        ["DELETE", "/api/fleet/x"],
      ] as const) {
        expect([kind, path, (await h.request(path, { method, headers })).status]).toEqual([kind, path, 403]);
      }
    }
    const refused = await h.request("/api/backup/run", { method: "POST" });
    expect(await refused.text()).toContain("Only the owner can do this");
  });
});

describe("the permission, over the API", () => {
  it("works from the next request, given or taken away", async () => {
    const { manager, other } = await two();
    const [managerId, otherId] = [await idOf(manager), await idOf(other)];
    const set = (b: Browser, id: string, canManage: boolean) =>
      b.request(canManagePath(id), { method: "PUT", json: { canManage } }).then((r) => r.status);

    expect(await set(other, otherId, true)).toBe(403);
    expect(await set(manager, managerId, false)).toBe(409);
    expect(await set(manager, otherId, true)).toBe(200);
    expect((await other.request(DEVICES_PATH)).status).toBe(200);
    expect(await session(other)).toMatchObject({ canManage: true });
    // Whoever has it may take it from the one that gave it.
    expect(await set(other, managerId, false)).toBe(200);
    expect((await manager.request(DEVICES_PATH)).status).toBe(403);
    expect(await session(manager)).toMatchObject({ canManage: false, managed: true, owner: true });
    expect(await set(manager, managerId, true)).toBe(403);
  });

  it("is asked for again once a body that was held back is here", async () => {
    const { h, manager, other } = await two();
    const [managerId, otherId] = [await idOf(manager), await idOf(other)];
    const { devices, settings } = h.services;
    /** The permission goes after the guard's check, while the server waits for the body. */
    const late = (path: string, method: string, json: object) => {
      devices.setCanManage(managerId, true);
      const body = new ReadableStream(
        {
          pull(controller) {
            devices.setCanManage(otherId, true);
            devices.setCanManage(managerId, false);
            controller.enqueue(new TextEncoder().encode(JSON.stringify(json)));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const init = { method, body, duplex: "half", headers: { "content-type": "application/json" } };
      return manager.request(path, init as RequestInit).then((r) => r.status);
    };
    const before = { devices: devices.list().length, name: settings.get().machineName };
    expect(await late(canManagePath(managerId), "PUT", { canManage: true })).toBe(403);
    expect(devices.canManage(managerId)).toBe(false);
    expect(await late(DEVICES_PATH, "POST", { kind: "client", name: "late" })).toBe(403);
    expect(await late("/api/settings", "PATCH", { machineName: "Late" })).toBe(403);
    expect({ devices: devices.list().length, name: settings.get().machineName }).toEqual(before);
    // What every device may change isn't held to it.
    expect(await late("/api/settings", "PATCH", { customHandoffs: [] })).toBe(200);
  });

  it("goes to the next sign-in once the last that had it signs out", async () => {
    const { h, manager, other } = await two();
    expect((await manager.request(`${DEVICES_PATH}/${await idOf(manager)}`, { method: "DELETE" })).status).toBe(204);
    expect(await session(other)).toMatchObject({ canManage: false, managed: false });
    // Signing in again in the browser that is waiting gives it.
    const again = await other.request(await other.callback());
    expect(again.status).toBe(302);
    expect(await session(other)).toMatchObject({ canManage: true, managed: true });
    expect(await session(await signInBrowser(h))).toMatchObject({ canManage: false });
  });

  it("says beside the devices whether another can manage it, which the last one's sign-out asks about", async () => {
    const { h, manager, other } = await two();
    const others = async () => ((await (await manager.request(DEVICES_PATH)).json()) as DeviceList).othersManage;
    expect(await others()).toBe(false);
    h.services.devices.setCanManage(await idOf(other), true);
    expect(await others()).toBe(true);
  });

  it("says as the last that had it signs out that the next to sign in gets it", async () => {
    const { h, manager } = await two();
    const second = await signInBrowser(h);
    expect(
      (await manager.request(canManagePath(await idOf(second)), { method: "PUT", json: { canManage: true } })).ok,
    ).toBe(true);
    const signOut = async (b: Browser) => (await b.request(SIGN_OUT_PATH, { method: "POST" })).headers.get("location")!;
    const said = async (path: string) => (await testBrowser(h).request(path)).text();
    const line = "the next browser to sign in can";
    expect(await said(await signOut(manager))).not.toContain(line);
    expect(await said(await signOut(second))).toContain(line);
  });

  it("is every page's on this computer with `local` sign-in, and an agent's of a program there", async () => {
    const h = createTestHarness({ role: "cortex", ...OWN_COMPUTER });
    const ask = (path: string, method: string, headers: Record<string, string>, json?: object) =>
      h.app.request(
        path,
        {
          method,
          headers: { host: "127.0.0.1:4317", "content-type": "application/json", ...headers },
          ...(json ? { body: JSON.stringify(json) } : {}),
        },
        { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
      );
    const page = { origin: "http://127.0.0.1:4317", "sec-fetch-site": "same-origin" };
    expect((await ask("/api/settings", "PATCH", page, { machineName: "Desk" })).status).toBe(200);
    expect((await ask("/api/settings", "PATCH", {}, { machineName: "Desk" })).status).toBe(403);
    expect((await ask("/api/backup/run", "POST", {})).status).toBe(403);
    const me = (await (await ask(SESSION_PATH, "GET", page)).json()) as SessionInfo;
    expect(me).toMatchObject({ local: true, canManage: true, managed: true, asks: [] });
    expect((await ask(MANAGE_ASK_PATH, "POST", page)).status).toBe(204);
    expect(h.services.devices.asks()).toEqual([]);
  });
});

describe("an ask to manage Cortex", () => {
  const ask = (b: Browser) => post(b, MANAGE_ASK_PATH);
  const names = async (b: Browser) => (await session(b)).asks.map((a) => a.id);

  it("shows on the devices that can manage Cortex and on the one that asks, once however often", async () => {
    const { h, manager, other } = await two();
    const third = await signInBrowser(h);
    expect(await session(other)).toMatchObject({ canManage: false, askedAt: null, managed: true, asks: [] });
    h.events.length = 0;
    expect(await ask(other)).toBe(204);
    expect(await ask(other)).toBe(204);
    expect(h.events.filter((e) => e.type === "devices.changed")).toHaveLength(1);
    expect(await names(manager)).toEqual([await idOf(other)]);
    const mine = await session(other);
    expect(mine).toMatchObject({ askedAt: expect.any(String) as string, asks: [] });
    // Another device that can't is told nothing of it.
    expect(await session(third)).toMatchObject({ askedAt: null, asks: [] });
    const { devices } = (await (await manager.request(DEVICES_PATH)).json()) as DeviceList;
    expect(devices.find((d) => d.id === mine.device.id)?.askedAt).toBe(mine.askedAt);
  });

  it("is taken back by the device itself, and by signing out", async () => {
    const { manager, other } = await two();
    await ask(other);
    expect((await other.request(MANAGE_ASK_PATH, { method: "DELETE" })).status).toBe(204);
    expect(await names(manager)).toEqual([]);
    await ask(other);
    const id = await idOf(other);
    expect(await names(manager)).toEqual([id]);
    await other.request("/auth/sign-out", { method: "POST" });
    expect(await names(manager)).toEqual([]);
    // Answered from a page that still shows it.
    const late = await manager.request(canManagePath(id), { method: "PUT", json: { canManage: true } });
    expect(late.status).toBe(404);
    expect((await manager.request(manageAskPath(id), { method: "DELETE" })).status).toBe(204);
  });

  it("is answered by two devices at once without either failing, and Allow holds", async () => {
    const { h, manager, other } = await two();
    const second = await signInBrowser(h);
    h.services.devices.setCanManage(await idOf(second), true);
    await ask(other);
    const id = await idOf(other);
    const allow = (b: Browser) => b.request(canManagePath(id), { method: "PUT", json: { canManage: true } });
    const both = await Promise.all([allow(manager), allow(second)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    // Not now, clicked on a page that hadn't heard yet, takes nothing away.
    expect((await second.request(manageAskPath(id), { method: "DELETE" })).status).toBe(204);
    expect(await session(other)).toMatchObject({ canManage: true, askedAt: null });
  });

  it("can't be answered by one that can't manage Cortex, its own included", async () => {
    const { h, manager, other } = await two();
    await ask(other);
    const id = await idOf(other);
    for (const b of [other, await signInBrowser(h)]) {
      const allow = await b.request(canManagePath(id), { method: "PUT", json: { canManage: true } });
      expect(allow.status).toBe(403);
      expect((await b.request(manageAskPath(id), { method: "DELETE" })).status).toBe(403);
    }
    expect(await names(manager)).toEqual([id]);
    expect(await session(other)).toMatchObject({ canManage: false });
  });
});
