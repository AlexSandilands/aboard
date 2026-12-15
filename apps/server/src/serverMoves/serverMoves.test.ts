import { existsSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  LOCAL_SERVER_MOVES_PATH,
  SIGN_IN_PATH,
  type CurrentServerMove,
  type ServerMovePreview,
  type ServerMoveView,
  type StartedServerMove,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAND_IN_PATH } from "../integrations/signIn/standIn.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { TEST_SIGN_IN } from "../test/harness.ts";

// Moving a whole Cortex to another one (ADR 0043), with both running for real and the owner's browser in between.

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  await stopServers();
  vi.restoreAllMocks();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** A Cortex that starts again, on the same port and data dir, when a move switches it to the copy. */
async function cortex(): Promise<{ now: () => BoardsServer; restarted: () => Promise<void> }> {
  let current = await boardsServer({ role: "cortex", signIn: TEST_SIGN_IN, port: await freePort() });
  let restarting: Promise<void> = Promise.resolve();
  const hook = (s: BoardsServer) =>
    s.server.onServerMove({
      relaunch: () => {
        restarting = (async () => {
          current = await s.restart();
          hook(current);
        })();
      },
    });
  hook(current);
  return { now: () => current, restarted: () => restarting };
}

/** The owner's browser on one Cortex: it keeps its cookie and follows nothing by itself. */
async function ownerBrowser(server: BoardsServer) {
  const cookies = new Map<string, string>();
  const request = async (path: string, init: RequestInit & { json?: unknown } = {}) => {
    const { json, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (cookies.size > 0) headers.set("cookie", [...cookies].map(([n, v]) => `${n}=${v}`).join("; "));
    if (rest.method && rest.method !== "GET") headers.set("origin", server.server.url);
    headers.set("accept", json === undefined ? "text/html" : "application/json");
    if (json !== undefined) headers.set("content-type", "application/json");
    const res = await fetch(new URL(path, server.server.url), {
      ...rest,
      headers,
      redirect: "manual",
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
    for (const line of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      cookies.set(name!, value!);
    }
    return res;
  };
  const started = await request(SIGN_IN_PATH);
  const standIn = new URL(started.headers.get("location")!, server.server.url);
  expect(standIn.pathname).toBe(STAND_IN_PATH);
  const code = `owner.${standIn.searchParams.get("code_challenge")}`;
  const signedIn = await request(
    `/auth/callback?${new URLSearchParams({ state: standIn.searchParams.get("state")!, code }).toString()}`,
  );
  expect(signedIn.status).toBe(302);
  const json = async <T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> => {
    const res = await request(path, init);
    if (!res.ok) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  };
  return { request, json };
}

const byId = (a: string[], b: string[]) => a[0]!.localeCompare(b[0]!);

type Browser = Awaited<ReturnType<typeof ownerBrowser>>;

async function seed(server: BoardsServer) {
  const ctx = server.server.ctx;
  const project = ctx.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  const task = ctx.services.tasks.create({
    projectId: project.id,
    title: "Do it",
    plan: { context: "Why", phases: [{ title: "One", steps: [{ title: "First" }] }] },
  });
  ctx.services.attachments.upload({ taskId: task.id, filename: "shot.png", mime: "image/png", bytes: PNG });
  ctx.services.secrets.set("github-token", "a board's secret");
  const second = await server.host.create({ name: "Side", color: 200 }, server.host.defaultId());
  const side = server.host.moving.contextOf(second.id)!;
  const other = side.services.projects.create({ title: "Notes" });
  side.services.tasks.create({ projectId: other.id, title: "On the second board", manual: true });
  // A machine that isn't connected now: it comes along, and is listed as not told.
  server.host.store.write(() =>
    server.host.store.machines.put({
      id: "m-engine",
      instanceId: "0b8f1f4e-2d4c-4d6b-9a0e-1f2a3b4c5d6e",
      name: "engine",
      routes: [],
      note: null,
      replacedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      prefix: "E",
      knownAs: server.server.ctx.instanceId,
    }),
  );
  return { task, second };
}

/** Starts a move to `to` and lets the owner allow it there; the browser comes back to the old Cortex. */
async function startMove(from: Browser, to: Browser, url: string): Promise<ServerMoveView> {
  const { allowUrl } = await from.json<StartedServerMove>(LOCAL_SERVER_MOVES_PATH, {
    method: "POST",
    json: { target: { kind: "address", url } },
  });
  expect(allowUrl).toBeTruthy();
  const question = await to.request(allowUrl!);
  expect(question.status).toBe(200);
  expect(await question.text()).toContain("Move a whole server here?");
  const fields = Object.fromEntries(new URL(allowUrl!).searchParams);
  const answer = await to.request("/auth/server-move", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...fields, decision: "allow" }).toString(),
  });
  expect(answer.status).toBe(303);
  const back = new URL(answer.headers.get("location")!);
  expect(back.pathname).toBe("/api/server-moves/allowed");
  const landed = await from.request(`${back.pathname}${back.search}`);
  expect(landed.status).toBe(200);
  return (await from.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`)).move!;
}

/** Waits for the move to reach `stage`, nudging it past the waits a restart of the new Cortex makes. */
async function until(from: Browser, stage: ServerMoveView["stage"]): Promise<ServerMoveView> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const { move } = await from.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`);
    if (move?.stage === stage) return move;
    if (move && ["failed", "cancelled"].includes(move.stage) && stage !== move.stage) {
      throw new Error(`the move ${move.stage}: ${move.error}`);
    }
    if (Date.now() > deadline) throw new Error(`the move is at ${move?.stage}: ${move?.error}`);
    if (move?.stage === "waiting")
      await from.request(`${LOCAL_SERVER_MOVES_PATH}/${move.id}/retry`, { method: "POST" });
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("moving the whole server to another Cortex", () => {
  it("copies every board, secret and image, archives the old one, and the new one runs once confirmed", async () => {
    const [old, fresh] = await Promise.all([cortex(), cortex()]);
    const { task, second } = await seed(old.now());
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);

    const preview = await atOld.json<ServerMovePreview>(`${LOCAL_SERVER_MOVES_PATH}/preview`);
    expect(preview.refusals).toEqual([]);
    expect(preview.counts).toMatchObject({ boards: 2, tasks: 2, images: 1 });

    const started = await startMove(atOld, atNew, fresh.now().server.url);
    expect(started.targetKind).toBe("address");
    const verifying = await until(atOld, "verifying");
    await fresh.restarted();
    expect(verifying.runners).toEqual([expect.objectContaining({ name: "engine", state: "unreached" })]);

    // The old one's boards are archived, as moved to the new address.
    const oldBoards = old.now().host.list();
    expect(oldBoards.every((b) => b.state === "archived")).toBe(true);
    expect(oldBoards[0]!.moved).toMatchObject({ state: "moved", to: fresh.now().server.url });

    // The new one runs the same boards, with the same ids, tasks and images, and the secrets sealed again.
    const now = fresh.now();
    const boards = now.host.list();
    expect(boards.map((b) => [b.id, b.state]).toSorted(byId)).toEqual(
      oldBoards.map((b) => [b.id, "open"]).toSorted(byId),
    );
    const first = now.host.moving.contextOf(now.host.defaultId())!;
    expect(first.services.tasks.detail(task.id).title).toBe("Do it");
    expect(first.services.secrets.get("github-token")).toEqual({ state: "ok", value: "a board's secret" });
    const images = join(now.config.homeDir, "attachments");
    expect(readdirSync(images, { recursive: true }).some((name) => String(name).endsWith(".png"))).toBe(true);
    const side = now.host.moving.contextOf(second.id)!;
    expect(side.services.tasks.summaries().map((t) => t.title)).toEqual(["On the second board"]);
    // Devices and machines came along, credentials and all: nothing joins again.
    const oldDevices = old
      .now()
      .host.store.devices.list()
      .map((d) => [d.id, d.secretHash]);
    expect(now.host.store.devices.list().map((d) => [d.id, d.secretHash])).toEqual(oldDevices);
    expect(now.host.store.machines.all().map((m) => m.name)).toEqual(["engine"]);
    // What the new Cortex had before is kept apart, not deleted.
    expect(existsSync(join(now.config.homeDir, "server-moves"))).toBe(true);

    const done = await atOld.json<ServerMoveView>(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/finish`, {
      method: "POST",
    });
    expect(done.stage).toBe("done");
    expect(done.keptUntil).toBeTruthy();
    const current = await atOld.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`);
    expect(current.movedTo?.address).toBe(now.server.url);
  }, 30_000);

  it("rolls back: the new one stands down and the old one's boards run again", async () => {
    const [old, fresh] = await Promise.all([cortex(), cortex()]);
    await seed(old.now());
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const started = await startMove(atOld, atNew, fresh.now().server.url);
    await until(atOld, "verifying");
    await fresh.restarted();

    const back = await atOld.json<ServerMoveView>(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/rollback`, {
      method: "POST",
    });
    expect(back.stage).toBe("rolled-back");
    expect(
      old
        .now()
        .host.list()
        .every((b) => b.state === "open"),
    ).toBe(true);
    expect(
      fresh
        .now()
        .host.list()
        .every((b) => b.state === "archived"),
    ).toBe(true);
  }, 30_000);

  it("refuses a Cortex that isn't empty, and changes nothing", async () => {
    const [old, full] = await Promise.all([cortex(), cortex()]);
    await seed(old.now());
    await seed(full.now());
    const [atOld, atFull] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(full.now())]);
    const { allowUrl } = await atOld.json<StartedServerMove>(LOCAL_SERVER_MOVES_PATH, {
      method: "POST",
      json: { target: { kind: "address", url: full.now().server.url } },
    });
    const question = await atFull.request(allowUrl!);
    expect(question.status).toBe(400);
    expect(await question.text()).toContain("isn&#39;t empty");
    expect(
      old
        .now()
        .host.list()
        .every((b) => b.state === "open"),
    ).toBe(true);
  }, 30_000);

  it("refuses to start while an agent is at work on a board", async () => {
    const old = await cortex();
    const { task } = await seed(old.now());
    const ctx = old.now().server.ctx;
    ctx.services.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: "6f1c2a52-8a43-4d0e-9a35-0d4b5e2f7c11", cwd: "/work" } },
      "claude-code",
    );
    const atOld = await ownerBrowser(old.now());
    const preview = await atOld.json<ServerMovePreview>(`${LOCAL_SERVER_MOVES_PATH}/preview`);
    expect(preview.refusals.length).toBeGreaterThan(0);
    const res = await atOld.request(LOCAL_SERVER_MOVES_PATH, {
      method: "POST",
      json: { target: { kind: "address", url: "http://127.0.0.1:1" } },
    });
    expect(res.status).toBe(409);
  }, 30_000);
});
