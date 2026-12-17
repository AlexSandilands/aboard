import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  BOARDS_PATH,
  DEVICES_PATH,
  localTimeZone,
  type AppSettings,
  type BoardList,
  type BoardSnapshot,
  type DeviceList,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppContext } from "../app.ts";
import { openDatabase, type Db } from "../db/database.ts";
import { createRepos } from "../db/repos/index.ts";
import { joinBoard } from "../integrations/fleet/join.ts";
import { agentHold } from "../sail/limits.ts";
import { openServerStore } from "./store.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { TEST_SIGN_IN } from "../test/harness.ts";
import { testBrowser } from "../test/signIn.ts";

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
    fetch(`${s.server.url}${path}`, { ...init, redirect: "manual" });
  const browser = testBrowser({ app: { request } as never }, { origin: s.server.url, headers: {}, peer: "127.0.0.1" });
  const back = await browser.request(await browser.callback("owner", returnTo));
  return { ...browser, back };
}
type Browser = Awaited<ReturnType<typeof signIn>>;

const read = async <T>(res: Promise<Response>): Promise<T> => (await (await res).json()) as T;
const addBoard = (browser: Browser, name: string) =>
  read<{ id: string }>(browser.request(BOARDS_PATH, { method: "POST", json: { name, color: 1 } }));
const reposOf = (s: BoardsServer, work: (repos: ReturnType<typeof createRepos>, db: Db) => void) => {
  const db = openDatabase(join(s.config.homeDir, "data.sqlite"));
  try {
    work(createRepos(db), db);
  } finally {
    db.close();
  }
};

describe("the devices of a cloud server", TIMEOUT, () => {
  afterEach(stopServers);

  it("signs in once for every board, and comes back to the page asked for", async () => {
    const s = await boardsServer(CLOUD);
    const browser = await signIn(s);
    const { id } = await addBoard(browser, "Personal");
    expect((await browser.request(`/b/${id}/api/board`)).status).toBe(200);
    expect((await fetch(`${s.server.url}/b/${id}/api/board`)).status).toBe(401);
    // A page asked for without signing in, whose board is kept.
    const asked = await fetch(`${s.server.url}/b/${id}/settings?task=1`, {
      headers: { accept: "text/html" },
      redirect: "manual",
    });
    const returnTo = new URL(asked.headers.get("location")!, s.server.url).searchParams.get("returnTo")!;
    expect(returnTo).toBe(`/b/${id}/settings?task=1`);
    const other = await signIn(s, returnTo);
    expect(other.back.headers.get("location")).toBe(`${s.server.url}/b/${id}/settings?task=1`);
  });

  it("signs nobody out when a server from before there were boards starts as this one", async () => {
    // As the version before left it: the devices in its one database, and no list of boards.
    const before = await boardsServer(CLOUD);
    const browser = await signIn(before);
    const { token } = await read<{ token: string }>(
      browser.request(DEVICES_PATH, {
        method: "POST",
        json: { kind: "client", name: "laptop" },
      }),
    );
    await before.stop();
    reposOf(before, (repos) => repos.settings.delete("serverCopy"));
    for (const end of ["", "-wal", "-shm"])
      rmSync(join(before.config.homeDir, `server.sqlite${end}`), {
        force: true,
      });

    const s = await boardsServer(before.config);
    const agent = await fetch(`${s.server.url}/api/session`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(agent.status).toBe(200);
    const request = (path: string) =>
      fetch(`${s.server.url}${path}`, {
        headers: {
          cookie: [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
        },
      });
    // Its cookie was for the port before: the server's own address is all it is checked against.
    expect((await request("/api/session")).status).toBe(200);
  });

  it("follows what an older version changed meanwhile, and what was revoked here stays so", async () => {
    const first = await boardsServer(CLOUD);
    const browser = await signIn(first);
    const add = (name: string) =>
      read<{ device: { id: string }; token: string }>(
        browser.request(DEVICES_PATH, {
          method: "POST",
          json: { kind: "client", name },
        }),
      );
    const [kept, revokedThere, revokedHere] = [await add("kept"), await add("there"), await add("here")];
    await browser.request(`${DEVICES_PATH}/${revokedHere.device.id}`, {
      method: "DELETE",
    });
    await first.stop();

    // An older version reads its own table: everyone is still in it.
    reposOf(first, ({ devices }) => {
      expect(devices.list().map((d) => d.name)).toEqual(expect.arrayContaining(["kept", "there"]));
      expect(devices.get(revokedHere.device.id)).toBeNull();
      devices.delete(revokedThere.device.id);
      devices.rename(kept.device.id, "kept, renamed");
      devices.add({
        ...devices.get(kept.device.id)!,
        id: "made-there",
        name: "made there",
      });
    });

    const s = await boardsServer(first.config);
    const names = s.host.store.devices
      .list()
      .filter((d) => d.kind === "client")
      .map((d) => d.name);
    expect(names.toSorted()).toEqual(["kept, renamed", "made there"]);
    expect(
      (
        await fetch(`${s.server.url}/api/session`, {
          headers: { authorization: `Bearer ${kept.token}` },
        })
      ).status,
    ).toBe(200);
  });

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
    const refused = await fetch(`${s.server.url}${BOARDS_PATH}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Mine", color: 1 }),
    });
    expect(refused.status).toBe(403);
    expect(await read<BoardList>(fetch(`${s.server.url}${BOARDS_PATH}`, { headers }))).toMatchObject({
      canManage: false,
    });
    // The assistant the owner talks to works over MCP alone, even with a credential made by hand.
    expect(
      (
        await fetch(`${s.server.url}${BOARDS_PATH}`, {
          headers: await credential("connector"),
        })
      ).status,
    ).toBe(403);
    expect(await read<BoardList>(browser.request(BOARDS_PATH))).toMatchObject({
      canManage: true,
    });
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
      const res = await fetch(`${s.server.url}/b/${board}/fleet/join`, {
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

  it("counts failed sign-ins for every board together, and for addresses of no board", async () => {
    const s = await boardsServer(CLOUD);
    const owner = await signIn(s);
    const { id } = await addBoard(owner, "Personal");
    const stranger = await signIn(s);
    const attempt = async (base: string) => {
      const callback = new URL(await stranger.callback(), s.server.url);
      callback.searchParams.set("code", "guess");
      return (await stranger.request(`${base}${callback.pathname}${callback.search}`)).status;
    };
    for (const base of ["", `/b/${id}`, "/b/aaaaaaaa", `/b/${id}`, ""]) {
      expect([await attempt(base), await attempt(base)]).toEqual([502, 502]);
    }
    for (const base of ["", `/b/${id}`, "/b/aaaaaaaa"]) expect(await attempt(base)).toBe(429);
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
      fetch(`${s.server.url}/fleet/join`, {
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
      fetch(`${s.server.url}${path}`, {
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
      const template = services.templates.create({
        name: "Bump",
        titlePattern: "Bump {{date}}",
      });
      const project = services.projects.create({
        title: "Alpha",
        repository: "github.com/o/alpha",
      });
      services.recurring.create(project.id, {
        name: "Daily",
        templateId: template.id,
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
    expect(agentHold(main!, { ...main!.sail.engine(), maxConcurrent: 1 }, at)).toBe("concurrency");
    expect(agentHold(main!, { ...main!.sail.engine(), maxConcurrent: 2 }, at)).toBeNull();
    personal!.sail.finish(run.id, { status: "succeeded", summary: "done" });
    expect(agentHold(main!, { ...main!.sail.engine(), maxConcurrent: 1 }, at)).toBeNull();
  });
});
