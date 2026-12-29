import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BOARDS_PATH,
  type AppSettings,
  type BoardList,
  type BoardSnapshot,
  type NotificationList,
  type TaskDetail,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createContext } from "../context.ts";
import { openDatabase } from "../db/database.ts";
import { openServerDatabase } from "../db/serverDatabase.ts";
import { startServer } from "../server.ts";
import type { Config } from "../config.ts";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import { boardsServer as startBoards, stopServers, type BoardsServer } from "../test/boards.ts";
import { TEST_SIGN_IN, withoutProcesses } from "../test/harness.ts";
import { LOCAL_SIGN_IN, serverConfig } from "../test/serverConfig.ts";
import { ownFetch } from "../test/ownFetch.ts";

/** `local` sign-in, as the Cortex on this computer has it: a page of its own needs no credential there (ADR 0041). */
/** The boards of a Cortex on this computer, which its own pages reach as the owner. */
const boardsServer = (given: Partial<Config> = {}, overrides?: IntegrationOverrides) =>
  startBoards({ signIn: LOCAL_SIGN_IN, ...given }, overrides);

// Each test runs whole servers.
const TIMEOUT = { timeout: 60_000 };
const quiet = { log: { warn: () => {}, info: () => {} } };

const addTask = async (s: BoardsServer, board: string, title: string) => {
  const { generalProjectId } = await s.json<BoardSnapshot>(`${board}/api/board`);
  return s.json<TaskDetail>(`${board}/api/tasks`, {
    method: "POST",
    json: { title, projectId: generalProjectId },
  });
};
const tasksOf = async (s: BoardsServer, board: string) =>
  (await s.json<BoardSnapshot>(`${board}/api/board`)).tasks.map((t) => `#${t.number} ${t.title}`);

const archive = (s: BoardsServer, id: string) => s.request(`${BOARDS_PATH}/${id}/archive`, { method: "POST" });

/** Reads a board's live updates until `done`, and returns what came. */
async function follow(s: BoardsServer, board: string) {
  const abort = new AbortController();
  const res = await ownFetch(`${s.server.url}${board}/events`, {
    signal: abort.signal,
  });
  const events: Array<{ type: string }> = [];
  let ended = false;
  const reader = res.body!.getReader();
  const read = async () => {
    const decoder = new TextDecoder();
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += decoder.decode(value, { stream: true });
      const parts = rest.split("\n\n");
      rest = parts.pop()!;
      for (const part of parts) {
        const data = /^data: (.+)$/m.exec(part)?.[1];
        if (data && data !== "{}") events.push(JSON.parse(data) as { type: string });
      }
    }
    ended = true;
  };
  const reading = read().catch(() => {});
  return {
    events,
    ended: () => ended,
    stop: async () => {
      abort.abort();
      await reading;
    },
  };
}

describe("the boards of a server", TIMEOUT, () => {
  afterEach(stopServers);

  it("has the one board it always had, where it was", async () => {
    const s = await boardsServer();
    const [board, ...others] = await s.list();
    expect(others).toEqual([]);
    expect(board).toMatchObject({
      name: "Main",
      state: "open",
      isDefault: true,
      path: "/",
      folder: s.config.homeDir,
      taskCount: 0,
    });
    expect(existsSync(join(s.config.homeDir, "data.sqlite"))).toBe(true);
    expect(existsSync(join(s.config.homeDir, "boards"))).toBe(false);
    expect(await s.json("/api/health")).toMatchObject({
      ok: true,
      role: "cortex",
    });
  });

  it("keeps tasks, numbers, views, images and live updates apart", async () => {
    const s = await boardsServer();
    const personal = await s.add("Personal");
    const at = `/b/${personal.id}`;
    expect(personal).toMatchObject({
      path: "/b/personal/",
      folder: join(s.config.homeDir, "boards", personal.id),
    });

    const [here, there] = [await follow(s, ""), await follow(s, at)];
    const mine = await addTask(s, "", "Work");
    const theirs = await addTask(s, at, "Home");
    expect([mine.number, theirs.number]).toEqual([1, 1]);
    expect(await tasksOf(s, "")).toEqual(["#1 Work"]);
    expect(await tasksOf(s, at)).toEqual(["#1 Home"]);
    // The first board has an address with its id too.
    const [first] = await s.list();
    expect(await tasksOf(s, `/b/${first!.id}`)).toEqual(["#1 Work"]);
    expect((await s.request(`${at}/api/tasks/${mine.id}`)).status).toBe(404);

    await s.json(`${at}/api/settings`, {
      method: "PATCH",
      json: { trashRetentionDays: 3, savedViews: [{ id: "v", name: "Mine", filters: {} }] },
    });
    const [ours, its] = [await s.json<AppSettings>("/api/settings"), await s.json<AppSettings>(`${at}/api/settings`)];
    expect([ours.savedViews.length, its.savedViews.length]).toEqual([0, 1]);
    // One of the settings every board shares (ADR 0050).
    expect([ours.trashRetentionDays, its.trashRetentionDays]).toEqual([3, 3]);

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const image = await s.json<{ id: string }>(`${at}/api/attachments?taskId=${theirs.id}&filename=a.png`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: png,
    });
    expect((await s.request(`${at}/api/attachments/${image.id}`)).status).toBe(200);
    expect((await s.request(`/api/attachments/${image.id}`)).status).toBe(404);
    expect(existsSync(join(personal.folder, "attachments", theirs.id))).toBe(true);

    const personalServices = s.host.readable().find((b) => b.id === personal.id)!.ctx.services;
    personalServices.notifications.notify({
      kind: "agent_request",
      dedupeKey: "k",
      title: "Look at Home",
      body: "",
      taskId: theirs.id,
    });
    const inbox = async (base: string) => (await s.json<NotificationList>(`${base}/api/notifications`)).items;
    expect((await inbox(at)).map((n) => n.title)).toEqual(["Look at Home"]);
    expect(await inbox("")).toEqual([]);

    await expect.poll(() => there.events.some((e) => e.type === "notification.created")).toBe(true);
    expect(here.events.some((e) => e.type === "notification.created")).toBe(false);
    const titles = (events: Array<{ type: string }>) =>
      events.flatMap((e) =>
        e.type === "task.upserted" ? [(e as unknown as { task: { title: string } }).task.title] : [],
      );
    expect(new Set(titles(here.events))).toEqual(new Set(["Work"]));
    expect(new Set(titles(there.events))).toEqual(new Set(["Home"]));
    await Promise.all([here.stop(), there.stop()]);

    const ids = s.host.contexts().map((ctx) => ctx.instanceId);
    expect(new Set(ids).size).toBe(2);
  });

  it("brings them back after a restart, with what was made on each", async () => {
    const first = await boardsServer();
    const personal = await first.add("Personal");
    await addTask(first, `/b/${personal.id}`, "Home");
    const s = await first.restart();
    expect((await s.list()).map((b) => [b.name, b.state, b.taskCount])).toEqual([
      ["Main", "open", 0],
      ["Personal", "open", 1],
    ]);
  });

  it("makes a board with the settings and the Sail of every other", async () => {
    const s = await boardsServer();
    await s.json("/api/settings", {
      method: "PATCH",
      json: { autoReview: true, t3Token: "secret" },
    });
    await s.json("/api/sail/engine", { method: "PATCH", json: { maxConcurrent: 4 } });
    const services = () => s.host.contexts().map((ctx) => ctx.services);
    services()[0]!.sail.setScope("board", null, "start_planned", { mode: "on" });
    const { id } = await s.add("Personal");

    expect(await s.json<AppSettings>(`/b/${id}/api/settings`)).toMatchObject({
      autoReview: true,
      t3TokenSet: true,
    });
    const { sail } = services()[1]!;
    expect(sail.engine()).toMatchObject({ maxConcurrent: 4 });
    expect(sail.modes()).toMatchObject([{ scopeKind: "board", automation: "start_planned", mode: "on" }]);
  });

  it("runs the others when one can't be opened, and says why at its address", async () => {
    const first = await boardsServer();
    const personal = await first.add("Personal");
    await addTask(first, "", "Work");
    await first.stop();
    writeFileSync(join(personal.folder, "data.sqlite"), "this is no database, whatever it is named");
    const s = await boardsServer(first.config, quiet);
    const [main, broken] = await s.list();
    expect(main).toMatchObject({ state: "open", taskCount: 1 });
    expect(broken).toMatchObject({
      name: "Personal",
      state: "failed",
      taskCount: null,
    });
    expect(broken!.error).toMatch(/not a database/);

    const at = `/b/${personal.id}`;
    const res = await s.request(`${at}/api/board`);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(`The board \\"Personal\\" couldn't be opened`);
    // It still lists the boards, which is how the page there says what is wrong.
    expect((await s.json<BoardList>(`${at}${BOARDS_PATH}`)).current).toBe(personal.id);
  });

  it("answers from an archived board rather than one that can't be opened", async () => {
    const first = await boardsServer();
    const personal = await first.add("Personal");
    await first.stop();
    rmSync(personal.folder, { recursive: true });
    const s = await boardsServer(first.config, quiet);
    const [main] = await s.list();
    // A move of the server archives every board that opens, the last one too.
    await s.host.moving.leaveAll([main!.id], { to: "http://cortex.test" }, () => {});
    s.host.moving.left(main!.id, "http://cortex.test");
    expect(s.host.defaultId()).toBe(main!.id);
    expect((await s.request(BOARDS_PATH)).status).toBe(200);
    // And it starts again like that, to show where the board went.
    await s.stop();
    const again = await boardsServer(first.config, quiet);
    expect(again.host.defaultId()).toBe(main!.id);
    expect((await again.list()).map((b) => b.state)).toEqual(["archived", "failed"]);
  });

  it("doesn't start a board whose database is gone as an empty one", async () => {
    const first = await boardsServer();
    const personal = await first.add("Personal");
    await first.stop();
    rmSync(personal.folder, { recursive: true });
    const s = await boardsServer(first.config, quiet);
    expect((await s.list())[1]).toMatchObject({
      state: "failed",
      error: expect.stringContaining("isn't there"),
    });
    expect(existsSync(personal.folder)).toBe(false);
  });

  it("doesn't start the first board anew either, and takes its file back", async () => {
    const first = await boardsServer();
    await addTask(first, "", "Work");
    await first.add("Personal");
    await first.stop();
    const { dbPath } = first.config;
    renameSync(dbPath, `${dbPath}.away`);
    const s = await boardsServer(first.config, quiet);
    const [main] = await s.list();
    expect(main).toMatchObject({
      name: "Main",
      state: "failed",
      error: expect.stringContaining("isn't there"),
    });
    // What is the server's still changes, and its copy there has nowhere to go.
    s.host.store.write(() => s.host.store.settings.set("timeZone", "Europe/Oslo"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(existsSync(dbPath)).toBe(false);

    renameSync(`${dbPath}.away`, dbPath);
    expect(
      (
        await s.request(`${BOARDS_PATH}/${main!.id}/restore`, {
          method: "POST",
        })
      ).status,
    ).toBe(200);
    expect(await tasksOf(s, "")).toEqual(["#1 Work"]);
  });

  it("doesn't start when its only board can't be opened", async () => {
    const config = serverConfig();
    writeFileSync(config.dbPath, "this is no database, whatever it is named");
    await expect(startServer(config, withoutProcesses(quiet))).rejects.toThrow(/not a database/);
  });

  it("closes the database of a board that can't be opened for another reason", () => {
    const config = serverConfig();
    // The file its id would be in.
    mkdirSync(join(config.homeDir, "instance-id"));
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    try {
      expect(() => createContext(config, withoutProcesses(quiet))).toThrow(/instance-id/);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
      rmSync(config.homeDir, { recursive: true });
    }
  });

  it("refuses a list a newer version wrote, and leaves it as it is", async () => {
    const config = serverConfig();
    const db = openServerDatabase(join(config.homeDir, "server.sqlite"));
    db.exec("PRAGMA user_version = 99");
    db.close();
    await expect(startServer(config, withoutProcesses(quiet))).rejects.toThrow(/newer version/);
  });

  it("answers for no board at an address of none", async () => {
    const s = await boardsServer();
    expect((await s.request("/b/zzzzzzzz/api/board")).status).toBe(404);
    expect((await s.request("/b/zzzzzzzz/mcp", { method: "POST", json: {} })).status).toBe(404);
  });

  it("opens the right board for links with no board in them", async () => {
    const s = await boardsServer();
    const [main] = await s.list();
    const { id } = await s.add("Personal");
    const work = await addTask(s, "", "Work");
    const home = await addTask(s, `/b/${id}`, "Home");
    const leadsTo = async (path: string) => {
      const res = await s.request(path, { headers: { accept: "text/html" } });
      return res.status === 302 ? res.headers.get("location") : null;
    };
    expect(await leadsTo("/")).toBeNull();
    expect(await leadsTo(`/b/${main!.id}/settings?task=1`)).toBe("/settings?task=1");
    // Never to another site, which is what two slashes in front would be.
    expect(await leadsTo(`/b/${main!.id}//evil.example/`)).toBe("/evil.example/");
    expect(await leadsTo(`/b/${main!.id}/\\evil.example/`)).toBe("/evil.example/");
    expect(await leadsTo("/b/personal/settings")).toBeNull();
    expect(await leadsTo(`/?task=${work.id}`)).toBeNull();
    expect(await leadsTo(`/?task=${home.id}`)).toBe(`/b/${id}/?task=${home.id}`);
    expect(await leadsTo("/?task=1")).toBeNull();

    // With the first board put away, a bare address is the other's, but for links that were the first one's.
    await archive(s, main!.id);
    expect(await leadsTo("/")).toBe(`/b/${id}/`);
    expect(await leadsTo("/stats")).toBe(`/b/${id}/stats`);
    expect(await leadsTo("/?task=1")).toBe(`/b/${main!.id}/?task=1`);
    expect(await leadsTo(`/b/${main!.id}/`)).toBe("/b/main/");
    expect(await leadsTo("/b/main/")).toBeNull();
    expect(await tasksOf(s, "")).toEqual(["#1 Home"]);
  });

  describe("the address of a page", () => {
    /** Where a page goes on to, all the way; its status and address when it stays. */
    const opens = async (s: BoardsServer, path: string) => {
      const seen: string[] = [];
      for (let at = path; ; at = seen.at(-1)!) {
        const res = await s.request(at, { headers: { accept: "text/html" } });
        if (res.status !== 302) return { status: res.status, at };
        const to = res.headers.get("location")!;
        expect(seen).not.toContain(to);
        seen.push(to);
      }
    };

    it("is under the board's name, which its id leads to with the rest of the address", async () => {
      const s = await boardsServer();
      const { id, path } = await s.add("Café & Work!");
      expect(path).toBe("/b/cafe-work/");
      expect((await opens(s, `/b/${id}`)).at).toBe("/b/cafe-work/");
      expect((await opens(s, `/b/${id}/settings/boards?task=3&q=a%20b`)).at).toBe(
        "/b/cafe-work/settings/boards?task=3&q=a%20b",
      );
      expect((await opens(s, "/b/Cafe-Work/stats")).at).toBe("/b/cafe-work/stats");
      expect((await opens(s, `/b/${id}//evil.example/`)).at).toBe("/b/cafe-work/evil.example/");
    });

    it("leaves what a program calls at the id, and has none of it at the name", async () => {
      const s = await boardsServer();
      const { id } = await s.add("Personal");
      await addTask(s, `/b/${id}`, "Home");
      expect((await s.request(`/b/${id}/api/board`)).status).toBe(200);
      for (const path of ["/api/board", "/mcp", "/events", "/fleet/tasks"]) {
        expect([path, (await s.request(`/b/personal${path}`)).status]).toEqual([path, 404]);
      }
      expect((await s.request("/b/personal/api/tasks", { method: "POST", json: { title: "Lost" } })).status).toBe(404);
      expect(await tasksOf(s, "")).toEqual([]);
    });

    it("has nothing for a program under a name, not even what the whole server answers", async () => {
      const s = await boardsServer();
      const { id } = await s.add("Personal");
      const gone = await s.add("Gone");
      await archive(s, gone.id);
      await s.request(`${BOARDS_PATH}/${gone.id}`, { method: "DELETE", json: { name: "Gone" } });
      // "personal" could be an id, and "my-work" couldn't; neither says whether a board has the name.
      for (const name of ["personal", "my-work", "nobodys1"]) {
        for (const path of [BOARDS_PATH, "/api/session", "/api/devices", "/auth"]) {
          expect([name, path, (await s.request(`/b/${name}${path}`)).status]).toEqual([name, path, 404]);
        }
        const made = await s.request(`/b/${name}${BOARDS_PATH}`, { method: "POST", json: { name: "Lost", color: 1 } });
        expect(made.status).toBe(404);
      }
      expect((await s.list()).map((b) => b.name)).toEqual(["Main", "Personal"]);
      // A page that was open when its board was deleted still learns of the others.
      for (const at of [id, gone.id]) {
        expect([at, (await s.request(`/b/${at}${BOARDS_PATH}`)).status]).toEqual([at, 200]);
      }
      expect((await s.request(`/b/${gone.id}/api/board`)).status).toBe(404);
    });

    it("follows a rename, after which the old one is no board's and the id still leads there", async () => {
      const s = await boardsServer();
      const { id } = await s.add("Personal");
      await s.json(`${BOARDS_PATH}/${id}`, { method: "PATCH", json: { name: "Home" } });
      expect((await s.list()).map((b) => b.path)).toEqual(["/", "/b/home/"]);
      expect((await opens(s, `/b/${id}/stats`)).at).toBe("/b/home/stats");
      // It stays where it is, in the page that says there is no such board: nothing sends it to another one.
      expect((await opens(s, "/b/personal/stats")).at).toBe("/b/personal/stats");
      expect((await s.request("/b/personal/api/board")).status).toBe(404);
      // Another board can have it then.
      const next = await s.add("Personal");
      expect(next.path).toBe("/b/personal/");
      expect((await opens(s, `/b/${next.id}/`)).at).toBe("/b/personal/");
    });

    it("keeps the older of two that read the same, and gives the other a number", async () => {
      const s = await boardsServer();
      const older = await s.add("Work");
      const newer = await s.add("Work!");
      expect([older.path, newer.path]).toEqual(["/b/work/", "/b/work-2/"]);
      expect((await opens(s, `/b/${newer.id}/`)).at).toBe("/b/work-2/");
      // With the older one gone, the other is there, and what it had for a moment leads nowhere.
      await archive(s, older.id);
      expect((await opens(s, `/b/${newer.id}/`)).at).toBe("/b/work-2/");
      const gone = await s.request(`${BOARDS_PATH}/${older.id}`, { method: "DELETE", json: { name: "Work" } });
      expect(gone.ok).toBe(true);
      expect((await opens(s, `/b/${newer.id}/`)).at).toBe("/b/work/");
      expect((await opens(s, `/b/${older.id}/`)).at).toBe(`/b/${older.id}/`);
      expect((await s.request(`/b/${older.id}/api/board`)).status).toBe(404);
    });

    it("counts an id before a name, whatever a board is called", async () => {
      const s = await boardsServer();
      const first = await s.add("One");
      const other = await s.add(first.id);
      expect(other.path).toBe(`/b/${first.id}-2/`);
      expect((await opens(s, `/b/${first.id}/`)).at).toBe("/b/one/");
      expect((await opens(s, `/b/${other.id}/`)).at).toBe(`/b/${first.id}-2/`);
      // Deleted, its links still open no other board.
      await archive(s, first.id);
      const gone = await s.request(`${BOARDS_PATH}/${first.id}`, { method: "DELETE", json: { name: "One" } });
      expect(gone.ok).toBe(true);
      expect((await s.list()).map((b) => b.path)).toEqual(["/", `/b/${first.id}-2/`]);
      expect((await opens(s, `/b/${first.id}/?task=1`)).at).toBe(`/b/${first.id}/?task=1`);
    });

    it("is the server's own for the first board, under its name only while that is put away", async () => {
      const s = await boardsServer();
      const [main] = await s.list();
      await s.add("Personal");
      expect((await opens(s, "/b/main/settings")).at).toBe("/settings");
      expect((await opens(s, `/b/${main!.id}/settings`)).at).toBe("/settings");
      await archive(s, main!.id);
      expect((await s.list()).map((b) => b.path).toSorted()).toEqual(["/b/main/", "/b/personal/"]);
      expect((await opens(s, `/b/${main!.id}/settings`)).at).toBe("/b/main/settings");
      expect((await opens(s, "/")).at).toBe("/b/personal/");
    });

    it("tells nobody who isn't signed in which names there are", async () => {
      const s = await startBoards({ role: "cortex", signIn: TEST_SIGN_IN });
      const { id } = await s.host.create({ name: "Secret plans", color: 1 });
      const asked = async (path: string) => {
        const res = await s.request(path, { headers: { accept: "text/html" }, redirect: "manual" });
        return [res.status, res.headers.get("location")?.replace(encodeURIComponent(path), "<path>")];
      };
      const nowhere = await asked("/b/no-such-board/");
      expect(nowhere[0]).toBe(302);
      expect(await asked("/b/secret-plans/")).toEqual(nowhere);
      expect(await asked(`/b/${id}/`)).toEqual(nowhere);
      // The sign-in pages are open to anybody, however their path is written: they are no pages of a board to send on.
      const named = /secret-plans/;
      const signIn = [
        "/%61uth",
        "/auth%2Fapp",
        "/%61uth/app",
        "/%61uth/signed-out",
        "/o%61uth/authorize",
        "/%61pi/health",
      ];
      for (const path of signIn) {
        expect([path, String((await asked(`/b/${id}${path}`))[1])]).not.toEqual([path, expect.stringMatching(named)]);
        // Nor does a guess tell a name that is there from one that isn't.
        expect([path, await asked(`/b/Secret-Plans${path}`)]).toEqual([path, await asked(`/b/No-Such-Board${path}`)]);
      }
      // Without a board in the address, where the default one is under its name: the first is put away.
      const [first] = s.host.list();
      await s.host.archive(first!.id);
      for (const path of ["/", ...signIn]) {
        const res = await s.request(path, { redirect: "manual" });
        const to = res.headers.get("location") ?? "";
        const next = to.startsWith("/b/") ? (await asked(to))[1] : to;
        expect([path, String(next)]).not.toEqual([path, expect.stringMatching(named)]);
      }
    });
  });

  it("renames a board, and refuses a name another has", async () => {
    const s = await boardsServer();
    const { id } = await s.add("Personal");
    const rename = (name: string) => s.request(`${BOARDS_PATH}/${id}`, { method: "PATCH", json: { name } });
    expect((await rename("Home")).status).toBe(200);
    expect((await rename("main")).status).toBe(409);
    expect(
      (
        await s.request(BOARDS_PATH, {
          method: "POST",
          json: { name: "HOME", color: 1 },
        })
      ).status,
    ).toBe(409);
    expect((await s.list()).map((b) => b.name)).toEqual(["Main", "Home"]);
  });

  it("calls the starter board untouched until it is renamed, has a task (purged too), a project or a board beside it", async () => {
    const s = await boardsServer();
    const id = s.host.defaultId();
    expect(s.host.moving.untouchedStarter()).toBe(id);
    const ctx = s.host.moving.contextOf(id)!;
    const { generalProjectId } = await s.json<BoardSnapshot>("/api/board");
    const task = ctx.services.tasks.create({ projectId: generalProjectId!, title: "Gone again" });
    ctx.services.tasks.delete([task.id], {}, "user");
    expect(s.host.moving.untouchedStarter()).toBeNull();
    // Purged for good, its number and the logbook still say it was there.
    ctx.services.tasks.purge([task.id], "user");
    expect(ctx.db.prepare("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 0 });
    expect(s.host.moving.untouchedStarter()).toBeNull();

    const projects = await boardsServer();
    projects.host.moving.contextOf(projects.host.defaultId())!.services.projects.create({ title: "App" });
    expect(projects.host.moving.untouchedStarter()).toBeNull();

    const renamed = await boardsServer();
    const rename = (name: string) =>
      renamed.request(`${BOARDS_PATH}/${renamed.host.defaultId()}`, { method: "PATCH", json: { name } });
    expect((await rename("Home")).status).toBe(200);
    expect(renamed.host.moving.untouchedStarter()).toBeNull();
    // Named back, it was still used; a restart doesn't forget it.
    expect((await rename("Main")).status).toBe(200);
    expect(renamed.host.moving.untouchedStarter()).toBeNull();
    expect((await renamed.restart()).host.moving.untouchedStarter()).toBeNull();

    // A board beside it would open in place of the boards brought.
    const beside = await boardsServer();
    await beside.add("Personal");
    expect(beside.host.moving.untouchedStarter()).toBeNull();
  });

  it("can't tell a first board it didn't make itself never renamed, so it isn't untouched", async () => {
    const s = await boardsServer();
    expect(s.host.moving.untouchedStarter()).toBe(s.host.defaultId());
    // As a board made by an earlier version, renamed and back maybe, comes up after an update: nothing marks it fresh.
    s.host.store.write(() => s.host.store.settings.delete("starterBoardFresh"));
    expect(s.host.moving.untouchedStarter()).toBeNull();
    expect((await s.restart()).host.moving.untouchedStarter()).toBeNull();
  });

  it("lets nothing but a page of its own change the boards", async () => {
    const s = await boardsServer();
    const { id } = await s.add("Personal");
    const bare = (path: string, method: string) =>
      ownFetch(`${s.server.url}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: "{}",
      });
    expect((await bare(BOARDS_PATH, "POST")).status).toBe(403);
    expect((await bare(`${BOARDS_PATH}/${id}`, "PATCH")).status).toBe(403);
    expect((await bare(`${BOARDS_PATH}/${id}/archive`, "POST")).status).toBe(403);
    expect((await bare(`${BOARDS_PATH}/${id}`, "DELETE")).status).toBe(403);
    expect((await bare(`/b/${id}${BOARDS_PATH}/${id}`, "DELETE")).status).toBe(403);
    expect(await s.list()).toHaveLength(2);
  });
});

describe("archiving, restoring and deleting", TIMEOUT, () => {
  afterEach(stopServers);

  const remove = (s: BoardsServer, id: string, name: string) =>
    s.request(`${BOARDS_PATH}/${id}`, { method: "DELETE", json: { name } });

  it("makes a board read-only and stops it, and starts it again", async () => {
    const s = await boardsServer();
    const { id } = await s.add("Personal");
    const at = `/b/${id}`;
    const task = await addTask(s, at, "Home");
    const stream = await follow(s, at);
    expect((await archive(s, id)).status).toBe(200);
    await expect.poll(stream.ended).toBe(true);

    expect(await tasksOf(s, at)).toEqual(["#1 Home"]);
    const refused = await s.request(`${at}/api/tasks/${task.id}`, {
      method: "PATCH",
      json: { title: "Changed" },
    });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("archived");
    // Past the route and the service, the database refuses too.
    const ctx = s.host.readable().find((b) => b.id === id)!.ctx;
    expect(() => ctx.services.tasks.update(task.id, { title: "Changed" }, "user")).toThrow(/archived/);
    expect(() => (ctx as unknown as { db: { exec(sql: string): void } }).db.exec("DELETE FROM tasks")).toThrow(
      /readonly/,
    );
    expect(await s.list()).toContainEqual(expect.objectContaining({ id, state: "archived", taskCount: 1 }));

    // Still so after a restart.
    const again = await s.restart();
    expect(
      (
        await again.request(`${at}/api/tasks`, {
          method: "POST",
          json: { title: "x", projectId: task.projectId },
        })
      ).status,
    ).toBe(409);
    expect((await again.request(`${BOARDS_PATH}/${id}/restore`, { method: "POST" })).status).toBe(200);
    await addTask(again, at, "Again");
    expect(await tasksOf(again, at)).toEqual(expect.arrayContaining(["#1 Home", "#2 Again"]));
  });

  it("keeps a board that runs, whichever it is", async () => {
    const s = await boardsServer();
    const [main] = await s.list();
    expect((await archive(s, main!.id)).status).toBe(409);
    const { id } = await s.add("Personal");
    await addTask(s, "", "Work");
    expect((await archive(s, main!.id)).status).toBe(200);
    // Addresses without a board are the other's now.
    expect((await s.json<BoardList>(BOARDS_PATH)).current).toBe(id);
    expect((await s.list()).find((b) => b.isDefault)?.id).toBe(id);
    expect((await archive(s, id)).status).toBe(409);
    expect(await tasksOf(s, `/b/${main!.id}`)).toEqual(["#1 Work"]);
  });

  it("isn't archived while agents are at work for it", async () => {
    const s = await boardsServer();
    const { id } = await s.add("Personal");
    const { services } = s.host.readable().find((b) => b.id === id)!.ctx;
    const task = await addTask(s, `/b/${id}`, "Home");
    const run = services.sail.record({
      automation: "review_prs",
      candidate: { dedupeKey: "k", summary: "review", taskId: task.id },
      dryRun: false,
    })!;
    services.sail.start(run.id);
    const refused = await archive(s, id);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("(#1)");
    services.sail.finish(run.id, { status: "succeeded", summary: "done" });

    // A session the user started counts as much as Sail's, until it is done.
    services.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: crypto.randomUUID(),
          cwd: s.config.homeDir,
        },
      },
      "user",
    );
    const [link] = services.tasks.detail(task.id).links;
    services.links.setSnapshot(link!.id, { status: "input", inApp: false });
    expect((await archive(s, id)).status).toBe(409);
    services.links.setSnapshot(link!.id, {
      status: "not_running",
      inApp: false,
    });

    // A machine that was removed says nothing any more.
    const machine = { id: crypto.randomUUID(), name: "Gone" };
    const there = {
      harness: "claude-code",
      sessionId: crypto.randomUUID(),
      cwd: "/work",
      machine,
    } as const;
    services.links.setSnapshot(services.links.add(task.id, { agentSession: there }, "user").id, {
      status: "busy",
      inApp: false,
    });
    expect((await archive(s, id)).status).toBe(200);
  });

  it("is archived whatever an archived task's session last said, as nothing reads it any more", async () => {
    const s = await boardsServer();
    const { id } = await s.add("Personal");
    const { services } = s.host.readable().find((b) => b.id === id)!.ctx;
    const task = await addTask(s, `/b/${id}`, "Home");
    const session = {
      harness: "codex",
      sessionId: crypto.randomUUID(),
      cwd: s.config.homeDir,
    } as const;
    const link = services.links.add(task.id, { agentSession: session }, "user");
    services.links.setSnapshot(link.id, { status: "running", inApp: false });
    expect((await archive(s, id)).status).toBe(409);
    services.tasks.update(task.id, { archived: true }, "user");
    expect((await archive(s, id)).status).toBe(200);
  });

  it("isn't deleted while a worktree in its folder has changes that aren't committed", async () => {
    const s = await boardsServer();
    const { id, folder } = await s.add("Personal");
    const repo = join(s.config.homeDir, "repo");
    const worktree = join(folder, "worktrees", "sessions", "repo", "1-abc");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" });
    mkdirSync(repo);
    git(repo, "init", "--quiet");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "first");
    git(repo, "worktree", "add", "--quiet", "-b", "work", worktree);
    writeFileSync(join(worktree, "draft.txt"), "not committed");
    await archive(s, id);

    const refused = await remove(s, id, "Personal");
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toContain(worktree);
    expect(existsSync(join(worktree, "draft.txt"))).toBe(true);
    git(worktree, "add", ".");
    git(worktree, "commit", "--quiet", "-m", "draft");
    expect((await remove(s, id, "Personal")).status).toBe(204);
    expect(existsSync(folder)).toBe(false);
    // What was committed is still in the repository, and git lets it be checked out again.
    git(repo, "switch", "--quiet", "work");
    expect(existsSync(join(repo, "draft.txt"))).toBe(true);
  });

  it("deletes an archived board for good, once its name is typed", async () => {
    const s = await boardsServer();
    const { id, folder } = await s.add("Personal");
    expect((await remove(s, id, "Personal")).status).toBe(409);
    await archive(s, id);
    expect((await remove(s, id, "personal")).status).toBe(400);
    expect(existsSync(folder)).toBe(true);
    expect((await remove(s, id, " Personal ")).status).toBe(204);
    expect(existsSync(folder)).toBe(false);
    expect((await s.list()).map((b) => b.name)).toEqual(["Main"]);
    expect((await s.request(`/b/${id}/api/board`)).status).toBe(404);
    expect((await (await s.restart()).list()).map((b) => b.name)).toEqual(["Main"]);
  });

  it("deletes the first board and leaves what is the server's and the others'", async () => {
    const s = await boardsServer();
    const [main] = await s.list();
    const { id } = await s.add("Personal");
    await addTask(s, `/b/${id}`, "Home");
    mkdirSync(join(s.config.homeDir, "runner"), { recursive: true });
    // The whole board as it was before a restore.
    const replaced = `${s.config.dbPath}.before-restore-2026-01-01T00-00-00-000Z`;
    writeFileSync(replaced, "");
    await archive(s, main!.id);
    expect((await remove(s, main!.id, "Main")).status).toBe(204);
    expect(existsSync(s.config.dbPath)).toBe(false);
    expect(existsSync(replaced)).toBe(false);
    expect(existsSync(join(s.config.homeDir, "runner"))).toBe(true);
    const again = await s.restart();
    expect((await again.list()).map((b) => [b.name, b.isDefault, b.taskCount])).toEqual([["Personal", true, 1]]);
    expect(existsSync(s.config.dbPath)).toBe(false);
  });

  /** A server whose first board was deleted, stopped, as if `left` of its files had been in use then. */
  async function firstDeleted(left: string[] | null) {
    const s = await boardsServer();
    const [main] = await s.list();
    await s.add("Personal");
    await archive(s, main!.id);
    await remove(s, main!.id, "Main");
    if (left) s.host.store.boards.setFilesLeft(main!.id, left);
    else s.host.store.db.exec("UPDATE deleted_boards SET files_left = NULL");
    await s.stop();
    return s.config;
  }

  it("removes what was in use when the first board was deleted, and never lists it again", async () => {
    const config = await firstDeleted(["data.sqlite", "worktrees"]);
    const db = openDatabase(config.dbPath);
    db.exec("UPDATE migrations SET applied_at = '2026-01-01T00:00:00.000Z'");
    db.close();
    mkdirSync(join(config.homeDir, "worktrees"), { recursive: true });
    const again = await boardsServer(config);
    expect((await again.list()).map((b) => b.name)).toEqual(["Personal"]);
    expect(existsSync(config.dbPath)).toBe(false);
    expect(existsSync(join(config.homeDir, "worktrees"))).toBe(false);
  });

  it("neither removes nor lists a database it can't read where a deleted board's was left", async () => {
    const config = await firstDeleted(["data.sqlite"]);
    writeFileSync(config.dbPath, "this is no database, whatever it is named");
    const again = await boardsServer(config, quiet);
    expect((await again.list()).map((b) => b.name)).toEqual(["Personal"]);
    expect(existsSync(config.dbPath)).toBe(true);
  });
});
