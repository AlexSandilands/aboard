import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  BRAND,
  brandEnv,
  DEVICES_PATH,
  LOCAL_SERVER_MOVES_PATH,
  SERVER_MOVE_HELLO_PATH,
  SERVER_MOVE_HOLD_MS,
  type ServerMoveHello,
  type ServerMoveView,
  type StartedServerMove,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../app.ts";
import type { BoardHost } from "../boards/host.ts";
import { createConnectionFile } from "../fleet/runner/connectionFile.ts";
import { startServer, type RunningServer, type ServiceParts } from "../server.ts";
import { loadSignIn } from "../signInConfig.ts";
import { stopServers, type BoardsServer } from "../test/boards.ts";
import { withoutProcesses } from "../test/harness.ts";
import { PNG, freePort, ownerBrowser } from "../test/moves.ts";
import { serverConfig } from "../test/serverConfig.ts";
import { cortex, seed, startMove, until, type Browser } from "../test/serverMoves.ts";
import { SERVER_WAIT } from "../test/timeouts.ts";
import { signInFileEnv, signInFilePath } from "./signInFile.ts";
import { serverMoveDir } from "./snapshot.ts";

// The first part of a server move (docs/features/server-moves.md#images-first): the images go while the boards still
// run, and what is at work here counts only as they go read-only.

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  await stopServers();
  vi.restoreAllMocks();
});

const IMAGE_PART = /\/images\/\d+\/\d+$/;
const FILE_PART = /\/files\/\d+\/\d+$/;

/** The old Cortex's way to the new one, counting the parts it sends; `before` runs ahead of each call. */
function line(before: (url: string, method: string) => Promise<Response | void> | Response | void = () => {}) {
  const sent = { images: 0, files: 0 };
  const moveFetch: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const answered = await before(url, init?.method ?? "GET");
    if (answered) return answered;
    if (init?.method === "PUT" && IMAGE_PART.test(url)) sent.images += 1;
    if (init?.method === "PUT" && FILE_PART.test(url)) sent.files += 1;
    return fetch(input, init);
  };
  return { sent, moveFetch };
}

/** Holds every image part until `release`; `reached` resolves at the first. */
function gate() {
  let release = () => {};
  let reach = () => {};
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const open = new Promise<void>((resolve) => (release = resolve));
  return {
    reached,
    release: () => release(),
    hold: async (url: string) => {
      if (!IMAGE_PART.test(url)) return;
      reach();
      await open;
    },
  };
}

const image = () => Buffer.concat([PNG, randomBytes(40)]);
const upload = (ctx: AppContext, taskId: string, bytes = image()) => ({
  ...ctx.services.attachments.upload({ taskId, filename: "shot.png", mime: "image/png", bytes }),
  bytes,
});
const states = (server: BoardsServer) => server.host.list().map((b) => b.state);
const contextOf = (server: BoardsServer) => server.host.moving.contextOf(server.host.defaultId())!;
const act = (at: Browser, move: { id: string }, what: string) =>
  at.json<ServerMoveView>(`${LOCAL_SERVER_MOVES_PATH}/${move.id}/${what}`, { method: "POST" });
/** The new host's side of the one move to it, and what it keeps of it on disk. */
const received = (server: BoardsServer) => {
  const [move] = server.host.store.serverMoves.all("to");
  return { state: move!.state, folder: serverMoveDir(server.config.homeDir, move!.id) };
};

const SESSION = "6f1c2a52-8a43-4d0e-9a35-0d4b5e2f7c11";
/** An agent at work on the task until `stop`. */
function work(ctx: AppContext, taskId: string) {
  const link = ctx.services.links.add(
    taskId,
    { agentSession: { harness: "claude-code", sessionId: SESSION, cwd: "/work" } },
    "claude-code",
  );
  return { stop: () => ctx.services.links.remove(link.id, "owner") };
}

/** Two Cortexes with a seeded old one, and the owner's browser at each. */
async function pair(oldSide: Parameters<typeof cortex>[0] = {}, newSide: Parameters<typeof cortex>[0] = {}) {
  const [old, fresh] = await Promise.all([cortex(oldSide), cortex(newSide)]);
  const { task, second } = await seed(old.now());
  const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
  const start = () => startMove(atOld, atNew, fresh.now().server.url);
  return { old, fresh, task, second, atOld, start };
}

/** A move on hold, as an agent is at work, to a joined machine that has the images by now; `now` is the machine's clock. */
async function heldOnMachine(now?: () => Date) {
  const old = await cortex();
  const { task } = await seed(old.now());
  const agent = work(old.now().server.ctx, task.id);
  const cortexHome = mkdtempSync(join(tmpdir(), `${BRAND.id}-cortex-`));
  const runnerHome = mkdtempSync(join(tmpdir(), `${BRAND.id}-runner-`));
  const cortexPort = await freePort();
  let moved: Promise<RunningServer> | null = null;
  const cortexConfig = () =>
    serverConfig({
      role: "cortex",
      homeDir: cortexHome,
      port: cortexPort,
      signIn: loadSignIn(
        { [brandEnv("SIGN_IN")]: "local", ...signInFileEnv(runnerHome) },
        { bind: "loopback", proxy: null },
      ),
    });
  const service: ServiceParts = {
    runner: () => null,
    cortexConfig,
    switchToCortex: () => void (moved = startServer(cortexConfig(), withoutProcesses())),
  };
  const startRunner = () =>
    startServer(
      serverConfig({ role: "runner", homeDir: runnerHome }),
      withoutProcesses({
        log: { warn: () => {}, info: () => {} },
        runnerHost: { outward: { fileCheckMs: 50, retryDelay: () => 100 } },
        ...(now ? { now } : {}),
      }),
      service,
    );
  const { token } = old.now().server.ctx.services.devices.add({ kind: "runner", name: "laptop" });
  createConnectionFile(runnerHome).write({
    url: old.now().server.url,
    token,
    board: { instanceId: old.now().server.ctx.instanceId, name: "Main" },
  });
  let runner: RunningServer | null = await startRunner();
  const stop = async () => {
    const running = runner;
    runner = null;
    await running?.close();
  };
  const end = async () => {
    await moved?.then((s) => s.close());
    await stop();
    rmSync(cortexHome, { recursive: true, force: true });
    rmSync(runnerHome, { recursive: true, force: true });
  };
  try {
    const joined = await vi.waitFor(() => {
      const machines = old.now().host.store.machines.all();
      const found = machines.find((m) => m.routes.length > 0);
      expect(found).toBeDefined();
      return found!;
    }, SERVER_WAIT);
    const atOld = await ownerBrowser(old.now());
    const url = `http://127.0.0.1:${cortexPort}`;
    const signIn = { kind: "passkey", publicUrl: url, ownerEmail: "", oidc: null, workos: null };
    const { move } = await atOld.json<StartedServerMove>(LOCAL_SERVER_MOVES_PATH, {
      method: "POST",
      json: { target: { kind: "machine", machineId: joined.id, signIn } },
    });
    await until(atOld, "on-hold");
    const incoming = join(serverMoveDir(cortexHome, move.id), "incoming");
    const start = async () => void (runner = await startRunner());
    return {
      old,
      task,
      agent,
      atOld,
      move,
      machine: { url, runnerHome, incoming, start, stop, end, moved: () => moved },
    };
  } catch (error) {
    await end();
    throw error;
  }
}

describe("the images of a server move", () => {
  it("go while the boards run, and one added, deleted or changed meanwhile ends up right", async () => {
    const held = gate();
    const { sent, moveFetch } = line(held.hold);
    const { old, fresh, task, atOld, start } = await pair({ moveFetch });
    const ctx = old.now().server.ctx;
    const [kept, deleted, changed] = [upload(ctx, task.id), upload(ctx, task.id), upload(ctx, task.id)];
    const lost = ctx.services.devices.add({ kind: "runner", name: "lost laptop" });
    await start();
    await held.reached;

    const view = await until(atOld, "images");
    // The three, and the one the seed has.
    expect(view).toMatchObject({ readOnly: false, progress: { done: 0, total: 4, bytes: 0 } });
    expect(view.progress!.totalBytes).toBe(3 * image().length + PNG.length);
    expect(states(old.now())).toEqual(["open", "open"]);
    // Everything goes on here: tasks, images, boards and devices.
    ctx.services.tasks.update(task.id, { title: "Changed while the images went" }, "owner");
    const added = upload(ctx, task.id);
    ctx.services.attachments.discard([deleted.id]);
    const now = image();
    writeFileSync(ctx.services.attachments.forTask(task.id).find((a) => a.id === changed.id)!.path, now);
    const made = await atOld.request("/api/boards", { method: "POST", json: { name: "Made meanwhile", color: 10 } });
    expect(made.status).toBe(201);
    const revoke = await atOld.request(`${DEVICES_PATH}/${lost.device.id}`, { method: "DELETE", json: {} });
    expect(revoke.ok).toBe(true);

    const names = ctx.services.attachments.forTask(task.id).map((a) => basename(a.path));
    held.release();
    expect(await until(atOld, "verifying")).toMatchObject({ readOnly: true, progress: null });
    await fresh.restarted();
    expect(states(old.now())).toEqual(["archived", "archived", "archived"]);
    expect(states(fresh.now())).toEqual(["open", "open", "open"]);
    const there = contextOf(fresh.now()).services;
    expect(there.tasks.detail(task.id).title).toBe("Changed while the images went");
    expect(there.devices.list().some((d) => d.id === lost.device.id)).toBe(false);
    expect(there.attachments.read(kept.id).bytes.equals(kept.bytes)).toBe(true);
    expect(there.attachments.read(added.id).bytes.equals(added.bytes)).toBe(true);
    expect(there.attachments.read(changed.id).bytes.equals(now)).toBe(true);
    const folder = join(fresh.now().host.moving.attachmentsDirOf(fresh.now().host.defaultId()), task.id);
    expect(readdirSync(folder).toSorted()).toEqual(names.toSorted());
    // Once the boards were read-only: the new and the changed image, the databases and the boards' ids alone.
    const listed = old.now().host.store.serverMoves.all("from")[0]!.data as { manifest: { files: unknown[] } };
    expect(sent.files).toBeLessThan(listed.manifest.files.length);
    expect(sent.images).toBe(4);
    // Nothing of what went ahead stays there.
    expect(readdirSync(received(fresh.now()).folder)).not.toContain("images.json");
  }, 45_000);

  it("go eight at a time, each tried again when it doesn't get through", async () => {
    let going = 0;
    let most = 0;
    const failed = new Map<string, number>();
    const { sent, moveFetch } = line(async (url) => {
      if (!IMAGE_PART.test(url)) return;
      going += 1;
      most = Math.max(most, going);
      await new Promise((resolve) => setTimeout(resolve, 20));
      going -= 1;
      const tries = failed.get(url) ?? 0;
      failed.set(url, tries + 1);
      // Twice for each: the third try gets through.
      if (tries < 2) throw new TypeError("connect ECONNRESET");
    });
    const { old, fresh, task, atOld, start } = await pair({ moveFetch });
    const images = Array.from({ length: 19 }, () => upload(old.now().server.ctx, task.id));
    await start();
    await until(atOld, "verifying");
    await fresh.restarted();
    expect(most).toBe(8);
    expect(sent.images).toBe(20);
    const there = contextOf(fresh.now()).services.attachments;
    expect(images.every((i) => there.read(i.id).bytes.equals(i.bytes))).toBe(true);
  }, 45_000);

  it("wait for the owner when work is running as the boards would lock, and aren't sent again", async () => {
    const { sent, moveFetch } = line();
    const { old, task, atOld, start } = await pair({ moveFetch });
    const ctx = old.now().server.ctx;
    const agent = work(ctx, task.id);
    const move = await start();
    const held = await until(atOld, "on-hold");
    expect(held).toMatchObject({ readOnly: false, error: null, progress: null });
    expect(held.refusals[0]!.items[0]).toContain("Do it");
    expect(states(old.now())).toEqual(["open", "open"]);
    expect(sent).toEqual({ images: 1, files: 0 });
    // Neither a pass by itself nor a restart goes on: the owner does.
    await old.now().host.serverMoves!.sender.sweep();
    expect((await until(atOld, "on-hold")).id).toBe(move.id);

    // Still at work: on hold again.
    await act(atOld, move, "retry");
    await until(atOld, "on-hold");
    agent.stop();
    upload(ctx, task.id);
    await act(atOld, move, "retry");
    expect((await until(atOld, "verifying")).refusals).toEqual([]);
    expect(sent.images).toBe(2);
  }, 45_000);

  it("stay on hold through a restart here, naming the work of every board together", async () => {
    const { old, task, second, atOld, start } = await pair();
    work(old.now().server.ctx, task.id);
    const side = old.now().host.moving.contextOf(second.id)!;
    const notes = side.services.projects.create({ title: "More notes" });
    work(side, side.services.tasks.create({ projectId: notes.id, title: "Tidy up" }).id);
    await start();
    await until(atOld, "on-hold");
    await old.restart();
    const { refusals } = await until(atOld, "on-hold");
    expect(refusals.map((r) => r.items)).toEqual([
      [expect.stringMatching(/^Main: .*Do it/), expect.stringMatching(/^Side: .*Tidy up/)],
    ]);
    expect(states(old.now())).toEqual(["open", "open"]);
  }, 45_000);

  it("wait too when work starts just as the boards go read-only, and take a board made then along", async () => {
    const { old, fresh, task, atOld, start } = await pair();
    const { host } = old.now();
    const leaveAll = host.moving.leaveAll.bind(host.moving);
    let agent: ReturnType<typeof work> | null = null;
    host.moving.leaveAll = async (...args) => {
      agent ??= work(old.now().server.ctx, task.id);
      return leaveAll(...args);
    };
    const move = await start();
    expect((await until(atOld, "on-hold")).refusals[0]!.items[0]).toMatch(/^Main: .*Do it/);
    expect(states(old.now())).toEqual(["open", "open"]);

    agent!.stop();
    let made = false;
    host.moving.leaveAll = async (...args) => {
      if (!made) {
        made = true;
        // Asked for before the boards began to lock.
        const leaving = vi.spyOn(host.serverMoves!, "leaving").mockReturnValue(false);
        await host.create({ name: "Just made", color: 10 });
        leaving.mockRestore();
      }
      return leaveAll(...args);
    };
    await act(atOld, move, "retry");
    await until(atOld, "verifying");
    await fresh.restarted();
    expect(states(old.now())).toEqual(["archived", "archived", "archived"]);
    expect(states(fresh.now())).toEqual(["open", "open", "open"]);
  }, 45_000);

  it("are dropped on the new host at once when the owner cancels, though it doesn't answer a part", async () => {
    const held = gate();
    const { moveFetch } = line(held.hold);
    const { old, fresh, atOld, start } = await pair({ moveFetch });
    const move = await start();
    await held.reached;
    expect(existsSync(received(fresh.now()).folder)).toBe(true);
    expect(await act(atOld, move, "cancel")).toMatchObject({ stage: "cancelled", readOnly: false, error: null });
    expect(states(old.now())).toEqual(["open", "open"]);
    expect(received(fresh.now()).state).toBe("cancelled");
    // The part that was on its way arrives after all: nothing is kept of it.
    held.release();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(existsSync(received(fresh.now()).folder)).toBe(false);
  }, 45_000);

  it("don't keep the boards read-only while the new host is told of a cancel", async () => {
    let reached = () => {};
    const copying = new Promise<void>((resolve) => (reached = resolve));
    let atCancel: string[] | null = null;
    const { moveFetch } = line((url) => {
      if (url.endsWith("/cancel")) atCancel = states(old.now());
      if (!FILE_PART.test(url)) return;
      reached();
      return new Promise<Response>(() => {});
    });
    const { old, fresh, atOld, start } = await pair({ moveFetch });
    const move = await start();
    await copying;
    expect(states(old.now())).toEqual(["archived", "archived"]);
    expect(await act(atOld, move, "cancel")).toMatchObject({ stage: "cancelled", readOnly: false });
    expect(atCancel).toEqual(["open", "open"]);
    expect(received(fresh.now()).state).toBe("cancelled");
  }, 45_000);

  it("aren't followed by an old copy when a move that failed is cut short as it ends", async () => {
    let held = true;
    let telling = () => {};
    const told = new Promise<void>((resolve) => (telling = resolve));
    const after: string[] = [];
    const { moveFetch } = line((url) => {
      if (url.endsWith("/build")) return Response.json({ error: { message: "No room for the copy" } }, { status: 409 });
      if (!held) after.push(new URL(url).pathname.split("/").at(-1)!);
      if (!url.endsWith("/cancel") || !held) return;
      telling();
      return new Promise<Response>(() => {});
    });
    const { old, fresh, task, atOld, start } = await pair({ moveFetch });
    const move = await start();
    await told;
    // The boards run again while the new host is told, and what is done in them is only here.
    expect(states(old.now())).toEqual(["open", "open"]);
    old.now().server.ctx.services.tasks.update(task.id, { title: "Changed after it failed" }, "owner");

    held = false;
    await old.restart();
    const failed = await until(atOld, "failed");
    expect(failed).toMatchObject({ id: move.id, readOnly: false });
    expect(failed.error).toBe("No room for the copy. The server runs here again, as it was.");
    expect(after).toEqual(["cancel"]);
    expect(states(old.now())).toEqual(["open", "open"]);
    expect(contextOf(old.now()).services.tasks.detail(task.id).title).toBe("Changed after it failed");
    expect(received(fresh.now()).state).toBe("cancelled");
  }, 45_000);

  it("are dropped after a restart that cut short a cancel on hold", async () => {
    let held = true;
    let telling = () => {};
    const told = new Promise<void>((resolve) => (telling = resolve));
    const { moveFetch } = line((url) => {
      if (!url.endsWith("/cancel") || !held) return;
      telling();
      return new Promise<Response>(() => {});
    });
    const { old, fresh, task, atOld, start } = await pair({ moveFetch });
    work(old.now().server.ctx, task.id);
    const move = await start();
    await until(atOld, "on-hold");
    // Never answered, as the server stops first.
    void act(atOld, move, "cancel").catch(() => undefined);
    await told;
    held = false;
    await old.restart();
    expect(await until(atOld, "cancelled")).toMatchObject({ id: move.id, readOnly: false, error: null });
    expect(received(fresh.now()).state).toBe("cancelled");
    expect(existsSync(received(fresh.now()).folder)).toBe(false);
  }, 45_000);

  it("are dropped when the owner cancels on hold", async () => {
    const { old, fresh, task, atOld, start } = await pair();
    work(old.now().server.ctx, task.id);
    const move = await start();
    await until(atOld, "on-hold");
    const ended = vi.fn<(moveId: string) => void>();
    fresh.now().server.onServerMove({ ended });
    expect((await act(atOld, move, "cancel")).stage).toBe("cancelled");
    expect(received(fresh.now()).state).toBe("cancelled");
    await vi.waitFor(() => expect(ended).toHaveBeenCalled());
    expect(existsSync(received(fresh.now()).folder)).toBe(false);
  }, 45_000);

  it("are kept on the new host while the move is on hold, for a day", async () => {
    let clock = Date.now();
    const now = () => new Date(clock);
    const { old, fresh, task, atOld, start } = await pair({ now }, { now });
    work(old.now().server.ctx, task.id);
    await start();
    await until(atOld, "on-hold");
    const { sender } = old.now().host.serverMoves!;
    for (let i = 0; i < 4; i++) {
      clock += 20 * 60_000;
      await sender.sweep();
      fresh.now().host.serverMoves!.receiver.sweep();
      expect(received(fresh.now()).state).toBe("allowed");
    }
    clock += SERVER_MOVE_HOLD_MS;
    await sender.sweep();
    const failed = await until(atOld, "failed");
    expect(failed.error).toContain("after a day on hold. Nothing changed here.");
    expect(received(fresh.now()).state).toBe("cancelled");
    expect(states(old.now())).toEqual(["open", "open"]);
  }, 45_000);

  it("end the move on hold when the new host let go of it, as it heard nothing for too long", async () => {
    let clock = Date.now();
    const { old, fresh, task, atOld, start } = await pair({}, { now: () => new Date(clock) });
    work(old.now().server.ctx, task.id);
    await start();
    await until(atOld, "on-hold");
    const ended = vi.fn<(moveId: string) => void>();
    fresh.now().server.onServerMove({ ended });
    clock += 90 * 60_000;
    fresh.now().host.serverMoves!.receiver.sweep();
    expect(received(fresh.now()).state).toBe("cancelled");
    // A machine's runner stops the Cortex it started for the move then, though the old one never says so.
    const [there] = fresh.now().host.store.serverMoves.all("to");
    await vi.waitFor(() => expect(ended).toHaveBeenCalledWith(there!.id));
    expect(existsSync(received(fresh.now()).folder)).toBe(false);
    await old.now().host.serverMoves!.sender.sweep();
    expect((await until(atOld, "failed")).error).toContain("Nothing came from the old Cortex for too long");
  }, 45_000);

  it("go on where they were when either side starts again", async () => {
    // Two get through before each side is started again; the rest are never answered.
    let through = 2;
    let stuck = 0;
    const { sent, moveFetch } = line((url) => {
      if (!IMAGE_PART.test(url)) return;
      if (through > 0) {
        through -= 1;
        return;
      }
      stuck += 1;
      return new Promise<Response>(() => {});
    });
    const { old, fresh, task, atOld, start } = await pair({ moveFetch });
    const images = Array.from({ length: 6 }, () => upload(old.now().server.ctx, task.id));
    const move = await start();
    const arrived = () => {
      const folder = join(received(fresh.now()).folder, "incoming");
      return existsSync(folder) ? readdirSync(folder).length : 0;
    };
    await vi.waitFor(() => expect([arrived(), stuck]).toEqual([2, 5]), SERVER_WAIT);

    [through, stuck] = [2, 0];
    await old.restart();
    expect(await until(atOld, "images")).toMatchObject({ id: move.id, readOnly: false });
    await vi.waitFor(() => expect([arrived(), stuck]).toEqual([4, 3]), SERVER_WAIT);

    // The new host is gone for a while: the calls that hang are given up with the restart here.
    await fresh.restart();
    through = Infinity;
    await old.restart();
    await until(atOld, "verifying");
    await fresh.restarted();
    expect(sent.images).toBe(7);
    const there = contextOf(fresh.now()).services.attachments;
    expect(images.every((i) => there.read(i.id).bytes.equals(i.bytes))).toBe(true);
  }, 60_000);

  it("go with the rest to a Cortex from before they went first, which work here refuses", async () => {
    let olderFrom = 1;
    let hellos = 0;
    const { sent, moveFetch } = line(async (url) => {
      if (!url.endsWith(SERVER_MOVE_HELLO_PATH)) return;
      hellos += 1;
      if (hellos < olderFrom) return;
      const { imagesFirst: _, ...older } = (await (await fetch(url)).json()) as ServerMoveHello;
      return Response.json(older);
    });
    const { old, fresh, task, atOld, start } = await pair({ moveFetch });
    const agent = work(old.now().server.ctx, task.id);
    const refused = await atOld.request(LOCAL_SERVER_MOVES_PATH, {
      method: "POST",
      json: { target: { kind: "address", url: fresh.now().server.url } },
    });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("Agents are at work");

    // Work that starts after the owner did ends the move, as nothing was sent that would be lost.
    [hellos, olderFrom] = [0, 2];
    const move = await start();
    const failed = await until(atOld, "failed");
    expect(failed).toMatchObject({ error: "The server can't move now. Nothing changed.", readOnly: false });
    expect(failed.refusals).toHaveLength(1);
    await atOld.request(`${LOCAL_SERVER_MOVES_PATH}/${move.id}/dismiss`, { method: "POST" });

    agent.stop();
    await start();
    await until(atOld, "verifying");
    await fresh.restarted();
    expect(sent.images).toBe(0);
    expect(states(fresh.now())).toEqual(["open", "open"]);
  }, 45_000);

  it("go first on a Move back too", async () => {
    const back = line();
    const { old, fresh, task, atOld, start } = await pair({}, { moveFetch: back.moveFetch });
    const before = upload(old.now().server.ctx, task.id);
    const move = await start();
    await until(atOld, "verifying");
    await fresh.restarted();
    await act(atOld, move, "finish");

    const there = await ownerBrowser(fresh.now());
    const added = upload(contextOf(fresh.now()), task.id);
    contextOf(fresh.now()).services.attachments.discard([before.id]);
    await there.json<StartedServerMove>(LOCAL_SERVER_MOVES_PATH, {
      method: "POST",
      json: { target: { kind: "back" } },
    });
    await until(there, "verifying");
    await old.restarted();
    expect(back.sent.images).toBe(2);
    const home = contextOf(old.now()).services.attachments;
    expect(home.read(added.id).bytes.equals(added.bytes)).toBe(true);
    expect(home.forTask(task.id).map((a) => a.id)).not.toContain(before.id);
    expect(states(old.now())).toEqual(["open", "open"]);
  }, 60_000);

  it("are kept on a machine whose runner starts again before the boards lock", async () => {
    const { old, task, agent, atOld, move, machine } = await heldOnMachine();
    try {
      expect(readdirSync(machine.incoming)).toHaveLength(1);
      await machine.stop();
      await machine.start();
      // The new Cortex runs there again, which keeps what came for as long as it hears of the move.
      await vi.waitFor(async () => {
        await old.now().host.serverMoves!.sender.sweep();
        expect((await fetch(`${machine.url}${SERVER_MOVE_HELLO_PATH}`)).status).toBe(200);
      }, SERVER_WAIT);
      expect(readdirSync(machine.incoming)).toHaveLength(1);
      agent.stop();
      await act(atOld, move, "retry");
      await until(atOld, "verifying");
      const ctx = ((await machine.moved()!).boards as BoardHost).contexts()[0]!;
      expect(ctx.services.tasks.detail(task.id).title).toBe("Do it");
      expect(ctx.services.attachments.forTask(task.id)).toHaveLength(1);
    } finally {
      await machine.end();
    }
  }, 45_000);

  it("don't stay on a machine that was off when the owner cancelled, nor does the sign-in", async () => {
    let clock = Date.now();
    const { atOld, move, machine } = await heldOnMachine(() => new Date(clock));
    try {
      const signIn = signInFilePath(machine.runnerHome);
      expect(readdirSync(machine.incoming)).toHaveLength(1);
      expect(existsSync(signIn)).toBe(true);
      await machine.stop();
      expect((await act(atOld, move, "cancel")).stage).toBe("cancelled");

      // Back in time for a move that goes on, for all it knows: it keeps what came.
      await machine.start();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(readdirSync(machine.incoming)).toHaveLength(1);
      expect(existsSync(signIn)).toBe(true);
      await machine.stop();

      clock += 90 * 60_000;
      await machine.start();
      await vi.waitFor(() => {
        expect(existsSync(machine.incoming)).toBe(false);
        expect(readdirSync(machine.runnerHome)).not.toContain("hosted-server-move.json");
      }, SERVER_WAIT);
      expect(existsSync(signIn)).toBe(false);
    } finally {
      await machine.end();
    }
  }, 45_000);
});
