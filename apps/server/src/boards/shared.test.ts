import {
  BACKUPS_PATH,
  BOARDS_PATH,
  DEVICES_PATH,
  MANAGE_ASK_PATH,
  SERVER_MOVE_ALLOWED_PATH,
  SESSION_PATH,
  canManagePath,
  localTimeZone,
  type AppSettings,
  type BoardList,
  type BoardSnapshot,
  type DeviceList,
  type SessionInfo,
} from "@repo/contracts";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppContext } from "../app.ts";
import { joinBoard } from "../fleet/runner/join.ts";
import { agentsFull } from "../sail/limits.ts";
import { openServerStore } from "./store.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { TEST_SIGN_IN } from "../test/harness.ts";
import { testBrowser } from "../test/signIn.ts";
import { ownFetch } from "../test/ownFetch.ts";

// What the boards of one server share: who may use it, its clock and the computer it is on (ADR 0033).

const TIMEOUT = { timeout: 60_000 };
const CLOUD = { role: "cortex", signIn: TEST_SIGN_IN } as const;
/** A Cortex on this computer, with `local` sign-in: a page of its own needs no credential there (ADR 0041). */
const ON_THIS_COMPUTER = {
  role: "cortex",
  signIn: {
    provider: { kind: "local" },
    ownerEmail: "",
    origin: null,
    cookieSecret: "a cookie secret that only tests use",
  },
} as const;

/** A browser of the owner's, on a whole server. */
async function signIn(s: BoardsServer, returnTo?: string) {
  const request = (path: string, init: RequestInit = {}) =>
    ownFetch(`${s.server.url}${path}`, { ...init, redirect: "manual" });
  const browser = testBrowser({ app: { request } as never }, { origin: s.server.url, headers: {}, peer: "127.0.0.1" });
  const back = await browser.request(await browser.callback("owner", returnTo));
  return { ...browser, back };
}
type Browser = Awaited<ReturnType<typeof signIn>>;

const read = async <T>(res: Promise<Response>): Promise<T> => (await (await res).json()) as T;
const addBoard = (browser: Browser, name: string) =>
  read<{ id: string }>(browser.request(BOARDS_PATH, { method: "POST", json: { name, color: 1 } }));
describe("the devices of a cloud server", TIMEOUT, () => {
  afterEach(stopServers);

  it("signs in once for every board, and comes back to the page asked for", async () => {
    const s = await boardsServer(CLOUD);
    const browser = await signIn(s);
    const { id } = await addBoard(browser, "Personal");
    expect((await browser.request(`/b/${id}/api/board`)).status).toBe(200);
    expect((await ownFetch(`${s.server.url}/b/${id}/api/board`)).status).toBe(401);
    // A page asked for without signing in, whose board is kept.
    const asked = await ownFetch(`${s.server.url}/b/${id}/settings?task=1`, {
      headers: { accept: "text/html" },
      redirect: "manual",
    });
    const returnTo = new URL(asked.headers.get("location")!, s.server.url).searchParams.get("returnTo")!;
    expect(returnTo).toBe(`/b/${id}/settings?task=1`);
    const other = await signIn(s, returnTo);
    expect(other.back.headers.get("location")).toBe(`${s.server.url}/b/${id}/settings?task=1`);
  });

  // Not an older version's state: the server writes its own list first and copies it to the board a moment later, so
  // a crash between the two leaves this.
  it("keeps a device added just before the server was cut off", async () => {
    const first = await boardsServer(CLOUD);
    await signIn(first);
    await first.stop();
    // In the server's list, and the copy never heard of it.
    const store = openServerStore(join(first.config.homeDir, "server.sqlite"));
    const [known] = store.devices.list();
    store.devices.add({ ...known!, id: "late", name: "late" });
    store.close();
    const s = await boardsServer(first.config);
    expect(s.host.store.devices.get("late")).not.toBeNull();
  });

  it("lets the owner alone change boards, and every agent see them", async () => {
    const s = await boardsServer(CLOUD);
    const browser = await signIn(s);
    const credential = async (kind: "client" | "connector") => {
      const { token } = await read<{ token: string }>(
        browser.request(DEVICES_PATH, {
          method: "POST",
          json: { kind, name: kind },
        }),
      );
      return {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };
    };
    const headers = await credential("client");
    const refused = await ownFetch(`${s.server.url}${BOARDS_PATH}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Mine", color: 1 }),
    });
    expect(refused.status).toBe(403);
    expect(await read<BoardList>(ownFetch(`${s.server.url}${BOARDS_PATH}`, { headers }))).toMatchObject({
      canManage: false,
    });
    // The assistant the owner talks to works over MCP alone, even with a credential made by hand.
    expect(
      (
        await ownFetch(`${s.server.url}${BOARDS_PATH}`, {
          headers: await credential("connector"),
        })
      ).status,
    ).toBe(403);
    expect(await read<BoardList>(browser.request(BOARDS_PATH))).toMatchObject({
      canManage: true,
    });
  });

  it("keeps the boards, moves and board files to a device that can manage Cortex, on every board", async () => {
    const s = await boardsServer(CLOUD);
    const manager = await signIn(s);
    const { id } = await addBoard(manager, "Personal");
    const other = await signIn(s);
    const allow = `/auth/server-move?${new URLSearchParams({ challenge: "x".repeat(43), state: "y".repeat(43), from: "https://old.example.com" }).toString()}`;
    for (const at of ["", `/b/${id}`]) {
      for (const [method, path] of [
        ["GET", DEVICES_PATH],
        ["POST", BOARDS_PATH],
        ["PATCH", `${BOARDS_PATH}/${id}`],
        ["DELETE", `${BOARDS_PATH}/${id}`],
        // Moving a project can make a board for it.
        ["POST", "/api/project-moves/preview"],
        ["POST", "/api/project-moves"],
        ["POST", "/api/task-moves/preview"],
        ["POST", "/api/task-moves"],
        ["GET", "/api/old-boards"],
        ["POST", "/api/old-boards/bring"],
        ["GET", "/api/server-moves"],
        ["POST", "/api/server-moves"],
        ["GET", "/api/board-files"],
        ["GET", "/api/board-files/export"],
        ["POST", "/api/board-files/import"],
        ["GET", BACKUPS_PATH],
        ["GET", `${BACKUPS_PATH}/boards`],
        ["GET", `${BACKUPS_PATH}/history?folder=main`],
        ["GET", `${BACKUPS_PATH}/diff?folder=main&commit=HEAD`],
        ["POST", `${BACKUPS_PATH}/run`],
        ["POST", `${BACKUPS_PATH}/key`],
        ["POST", `${BACKUPS_PATH}/check`],
        ["POST", `${BACKUPS_PATH}/connect`],
        ["DELETE", `${BACKUPS_PATH}/repository`],
        ["POST", `${BACKUPS_PATH}/restore-tasks`],
        ["POST", `${BACKUPS_PATH}/restore-board`],
        ["POST", `${BACKUPS_PATH}/bring-back`],
        ["GET", allow],
      ] as const) {
        const init = { method, ...(method === "GET" ? {} : { json: {} }) };
        const refused = await other.request(`${at}${path}`, init);
        expect([method, `${at}${path}`, refused.status]).toEqual([method, `${at}${path}`, 403]);
        expect(await refused.text()).toMatch(/can(?:'|&#39;)t manage Cortex/);
      }
      expect((await manager.request(`${at}${allow}`)).status).not.toBe(403);
      expect((await manager.request(`${at}${BACKUPS_PATH}`)).status).toBe(200);
      expect((await other.request(`${at}/api/board`)).status).toBe(200);
      expect(await read<BoardList>(other.request(`${at}${BOARDS_PATH}`))).toMatchObject({ canManage: false });
    }
    expect(s.host.list()).toHaveLength(2);
  });

  it("lets no server move here from a device that can't manage Cortex, nor one that can't any more", async () => {
    const s = await boardsServer(CLOUD);
    const manager = await signIn(s);
    const other = await signIn(s);
    const { device } = await read<SessionInfo>(other.request(SESSION_PATH));
    const fields = { challenge: "x".repeat(43), state: "y".repeat(43), from: "https://old.example.com" };
    const page = `/auth/server-move?${new URLSearchParams(fields).toString()}`;
    const answer = (browser: typeof other) =>
      browser.request("/auth/server-move", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...fields, decision: "allow" }).toString(),
      });
    const refused = async () => {
      const res = await answer(other);
      expect([res.status, res.headers.get("location")]).toEqual([403, null]);
      expect(await res.text()).toContain("This device can&#39;t manage Cortex");
    };
    const allow = (canManage: boolean) =>
      manager.request(canManagePath(device.id), { method: "PUT", json: { canManage } });

    await refused();
    // The question was on screen while the permission was taken away.
    expect((await allow(true)).status).toBe(200);
    expect((await other.request(page)).status).toBe(200);
    expect((await allow(false)).status).toBe(200);
    await refused();
    const allowed = await answer(manager);
    expect(allowed.status).toBe(303);
    expect(new URL(allowed.headers.get("location")!).searchParams.get("code")).toBeTruthy();
  });

  it("lets nobody else use a route of the server's own that writes", async () => {
    const s = await boardsServer(CLOUD);
    const manager = await signIn(s);
    const other = await signIn(s);
    const { token } = await read<{ token: string }>(
      manager.request(DEVICES_PATH, { method: "POST", json: { kind: "client", name: "agent" } }),
    );
    // Those `publicGuard.test.ts` can't list, as its harness has no server around the board.
    const routes = createApp(s.host.moving.contextOf(s.host.defaultId())!).routes.filter(
      ({ method, path }) =>
        !["ALL", "GET"].includes(method) &&
        /^\/api\/(?:boards|project-moves|task-moves|server-moves|old-boards|board-files)(?:\/|$)/.test(path),
    );
    for (const family of ["boards", "project-moves", "task-moves", "server-moves", "old-boards", "board-files"]) {
      expect([family, routes.some(({ path }) => path.startsWith(`/api/${family}`))]).toEqual([family, true]);
    }
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    for (const { method, path } of routes) {
      const url = path.replace(/:\w+(\{[^}]*\})?/g, "x");
      expect([method, path, (await other.request(url, { method, json: {} })).status]).toEqual([method, path, 403]);
      const program = await ownFetch(`${s.server.url}${url}`, { method, headers, body: "{}" });
      expect([method, path, program.status]).toEqual([method, path, 403]);
    }
  });

  it("lets the new Cortex's answer to a move back in on this computer, and nothing else from another site", async () => {
    const s = await boardsServer(ON_THIS_COMPUTER);
    const ask = (path: string) => ownFetch(`${s.server.url}${path}`, { headers: { "sec-fetch-site": "cross-site" } });
    const back = await ask(`${SERVER_MOVE_ALLOWED_PATH}?${new URLSearchParams({ state: "x", code: "y" }).toString()}`);
    expect(back.status).toBe(400);
    expect(await back.text()).toContain("Start it again in Settings, under Move server");
    for (const path of ["/api/server-moves/current", `${SERVER_MOVE_ALLOWED_PATH}/`, DEVICES_PATH]) {
      expect([path, (await ask(path)).status]).toEqual([path, 403]);
    }
  });

  it("tells every board's pages when a device asks and is allowed, and keeps both through a restart", async () => {
    const s = await boardsServer(CLOUD);
    const manager = await signIn(s);
    const { id } = await addBoard(manager, "Personal");
    const other = await signIn(s);
    const heard: string[] = [];
    for (const board of s.host.list()) {
      s.host.moving.contextOf(board.id)!.bus.subscribe((e) => {
        if (e.type === "devices.changed") heard.push(board.id);
      });
    }
    expect((await other.request(`/b/${id}${MANAGE_ASK_PATH}`, { method: "POST" })).status).toBe(204);
    expect(heard.toSorted()).toEqual(
      s.host
        .list()
        .map((b) => b.id)
        .toSorted(),
    );
    const { asks } = await read<SessionInfo>(manager.request(SESSION_PATH));
    expect(asks).toHaveLength(1);
    const again = await s.restart();
    expect(again.host.store.devices.get(asks[0]!.id)).toMatchObject({ canManage: false, askedAt: asks[0]!.askedAt });
    expect(again.host.store.devices.list().filter((d) => d.canManage)).toHaveLength(1);
  });

  it("counts wrong join codes for every board together", async () => {
    const s = await boardsServer(CLOUD);
    const browser = await signIn(s);
    const { id } = await addBoard(browser, "Personal");
    const { code } = await read<{ code: string }>(
      browser.request(`/b/${id}/api/fleet/join-codes`, {
        method: "POST",
        json: {},
      }),
    );
    const tryCode = async (board: string, tried: string) => {
      const res = await ownFetch(`${s.server.url}/b/${board}/fleet/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: tried,
          machine: { instanceId: crypto.randomUUID(), name: "desk" },
        }),
      });
      return res.text();
    };
    for (let i = 0; i < 10; i++) expect(await tryCode(s.host.defaultId(), "WRNG-WRNG")).not.toContain("Too many");
    expect(await tryCode(id, code)).toContain("Too many wrong codes");
  });

  it("counts failed sign-ins for every board together, and at a deleted one's address", async () => {
    const s = await boardsServer(CLOUD);
    const owner = await signIn(s);
    const { id } = await addBoard(owner, "Personal");
    const { id: gone } = await addBoard(owner, "Gone");
    await owner.request(`${BOARDS_PATH}/${gone}/archive`, { method: "POST" });
    await owner.request(`${BOARDS_PATH}/${gone}`, { method: "DELETE", json: { name: "Gone" } });
    const stranger = await signIn(s);
    const attempt = async (base: string) => {
      const callback = new URL(await stranger.callback(), s.server.url);
      callback.searchParams.set("code", "guess");
      return (await stranger.request(`${base}${callback.pathname}${callback.search}`)).status;
    };
    for (const base of ["", `/b/${id}`, `/b/${gone}`, `/b/${id}`, ""]) {
      // Nobody signs in where no board has been, so nothing is guessed or counted there.
      expect(await attempt("/b/aaaaaaaa")).toBe(404);
      expect([await attempt(base), await attempt(base)]).toEqual([502, 502]);
    }
    for (const base of ["", `/b/${id}`, `/b/${gone}`]) expect(await attempt(base)).toBe(429);
  });

  it("takes a machine's connection on the board it joined, whatever address it was told", async () => {
    const s = await boardsServer(CLOUD);
    const browser = await signIn(s);
    const { id } = await addBoard(browser, "Personal");
    const code = await read<{ code: string }>(
      browser.request(`/b/${id}/api/fleet/join-codes`, {
        method: "POST",
        json: {},
      }),
    );
    const joined = await read<{
      token: string;
      board: { instanceId: string; name: string };
    }>(
      ownFetch(`${s.server.url}/fleet/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: code.code,
          machine: { instanceId: crypto.randomUUID(), name: "desk" },
        }),
      }),
    );
    const personal = s.host.readable().find((b) => b.id === id)!.ctx;
    expect(joined.board.instanceId).toBe(personal.instanceId);
    expect(joined.board.name).toBe("cortex-personal");

    // The address its page shows names the board, so the machine checks the right one before it sends the code.
    const second = await read<{ code: string }>(
      browser.request(`/b/${id}/api/fleet/join-codes`, {
        method: "POST",
        json: {},
      }),
    );
    const admitted: string[] = [];
    await joinBoard(`${s.server.url}/b/${id}/settings`, {
      code: second.code,
      machine: { instanceId: crypto.randomUUID(), name: "laptop" },
      admit: (instanceId) => admitted.push(instanceId),
    });
    expect(admitted).toEqual([personal.instanceId]);

    const connect = (path: string) =>
      ownFetch(`${s.server.url}${path}`, {
        headers: { authorization: `Bearer ${joined.token}` },
      });
    expect(await read(connect("/fleet/connect"))).toMatchObject({
      board: { instanceId: personal.instanceId },
    });
    expect((await connect(`/b/${id}/fleet/connect`)).status).toBe(200);
    // A machine works for every board of the server (ADR 0038), so its credential is good on each.
    const main = s.host.defaultId();
    expect((await connect(`/b/${main}/fleet/connect`)).status).toBe(200);
    // One list of devices, whichever board's page shows it.
    const { devices } = await read<DeviceList>(browser.request(DEVICES_PATH));
    expect(devices.map((d) => d.name)).toContain("desk");
    // Not gone with the board it joined. Having never connected, it is the next board's as it does.
    await browser.request(`${BOARDS_PATH}/${id}/archive`, { method: "POST" });
    const mainBoard = s.host.readable().find((b) => b.id === main)!.ctx;
    expect(await read(connect("/fleet/connect"))).toMatchObject({
      board: { instanceId: mainBoard.instanceId },
    });
    await browser.request(`${BOARDS_PATH}/${id}`, {
      method: "DELETE",
      json: { name: "Personal" },
    });
    expect((await connect("/fleet/connect")).status).toBe(200);
  });
});

describe("the clock of a cloud server", TIMEOUT, () => {
  // By name: on Windows, taking TZ away leaves the clock where it was.
  const own = localTimeZone();
  const restoreTimeZone = () => {
    process.env.TZ = own;
  };
  beforeEach(() => {
    process.env.TZ = "UTC";
  });
  afterEach(async () => {
    await stopServers();
    restoreTimeZone();
  });

  it("is one for every board, and a change starts the schedules of each again", async () => {
    const first = await boardsServer(CLOUD);
    const browser = await signIn(first);
    const { id } = await addBoard(browser, "Personal");
    const third = await addBoard(browser, "Asleep");
    const bases = ["", `/b/${id}`, `/b/${third.id}`];
    const cursor = ({ services }: AppContext) =>
      services.recurring.list(services.projects.list().find((p) => p.title === "Alpha")!.id)[0]!.lastDueAt;
    const dueOf = (s: BoardsServer, i: number) => cursor(s.host.contexts()[i]!);
    for (const { services } of first.host.contexts()) {
      const project = services.projects.create({
        title: "Alpha",
        repository: "github.com/o/alpha",
      });
      services.recurring.create(project.id, {
        name: "Daily",
        taskTitle: "Bump {{date}}",
        schedule: { kind: "weekly", days: [1], time: "09:00" },
      });
    }
    await browser.request(`${BOARDS_PATH}/${third.id}/archive`, {
      method: "POST",
    });

    const before = [dueOf(first, 0), dueOf(first, 1), dueOf(first, 2)];
    const set = await browser.request(`/b/${id}/api/settings`, {
      method: "PATCH",
      json: { timeZone: "America/New_York" },
    });
    expect(set.status).toBe(200);
    expect(localTimeZone()).toBe("America/New_York");
    for (const [i, base] of bases.entries()) {
      expect((await read<AppSettings>(browser.request(`${base}/api/settings`))).timeZone).toBe("America/New_York");
      // Every schedule goes by the same instant.
      expect(first.host.contexts()[i]!.services.settings.timeZoneChangedAt()).not.toBeNull();
    }
    expect(dueOf(first, 0)).not.toBe(before[0]);
    expect(dueOf(first, 1)).not.toBe(before[1]);
    expect(dueOf(first, 2)).toBe(before[2]);
    // Only the first browser to come fills it in, on whichever board.
    const filled = await read<{ filled: boolean }>(
      browser.request("/api/settings/time-zone", {
        method: "POST",
        json: { timeZone: "Europe/London" },
      }),
    );
    expect(filled.filled).toBe(false);

    // A board that slept through it catches up as it starts again.
    expect(
      (
        await browser.request(`${BOARDS_PATH}/${third.id}/restore`, {
          method: "POST",
        })
      ).status,
    ).toBe(200);
    expect(dueOf(first, 2)).not.toBe(before[2]);

    // And the next start has it before it opens a board, without starting the schedules again.
    const due = dueOf(first, 0);
    await first.stop();
    process.env.TZ = "UTC";
    const s = await boardsServer(first.config);
    expect(localTimeZone()).toBe("America/New_York");
    expect(dueOf(s, 0)).toBe(due);
  });
});

describe("the agents of a computer", TIMEOUT, () => {
  afterEach(stopServers);

  it("fill one limit, whichever board they work for", async () => {
    const s = await boardsServer(ON_THIS_COMPUTER);
    const { id } = await s.add("Personal");
    const [main, personal] = s.host.contexts().map((ctx) => ctx.services);
    const { generalProjectId } = await s.json<BoardSnapshot>(`/b/${id}/api/board`);
    const task = personal!.tasks.create({
      projectId: generalProjectId!,
      title: "Home",
    });
    const run = personal!.sail.record({
      automation: "review_prs",
      candidate: { dedupeKey: "k", summary: "review", taskId: task.id },
      dryRun: false,
    })!;
    personal!.sail.start(run.id);
    expect(main!.sail.agentsElsewhere()).toBe(1);
    expect(personal!.sail.agentsElsewhere()).toBe(0);
    const at = new Date();
    expect(agentsFull(main!, { ...main!.sail.engine(), maxConcurrent: 1 }, at)).toBe(true);
    expect(agentsFull(main!, { ...main!.sail.engine(), maxConcurrent: 2 }, at)).toBe(false);
    personal!.sail.finish(run.id, { status: "succeeded", summary: "done" });
    expect(agentsFull(main!, { ...main!.sail.engine(), maxConcurrent: 1 }, at)).toBe(false);
  });
});

describe("when a board was last used", TIMEOUT, () => {
  afterEach(stopServers);

  it("is noted without any board reading its tasks again", async () => {
    const s = await boardsServer(ON_THIS_COMPUTER);
    const { id } = await s.add("Personal");
    const { tasks, projects } = s.host.contexts()[0]!.services;
    const task = tasks.create({ projectId: projects.list()[0]!.id, title: "Shelves" });
    const lastUsed = async () => (await s.list()).map((b) => b.lastUsedAt);
    const before = await lastUsed();
    const kept = tasks.summary(task.id);
    const main = s.host.defaultId();
    await s.json(`/b/${main}/api/board`);
    await s.json(`/b/${id}/api/board`);
    expect(await lastUsed()).not.toEqual(before);
    expect(tasks.summary(task.id)).toBe(kept);
  });
});
