import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BRAND,
  brandEnv,
  DEVICES_PATH,
  LOCAL_SERVER_MOVES_PATH,
  PASSKEY_NEW_OPTIONS_PATH,
  PASSKEY_NEW_PATH,
  SERVER_MOVES_PATH,
  BOARDS_PATH,
  type BackedUpBoard,
  type BoardList,
  type Backups,
  SESSION_PATH,
  type CurrentServerMove,
  type DeployKey,
  type ServerMovePreview,
  type ServerMoveView,
  type SessionInfo,
  type StartedServerMove,
} from "@repo/contracts";
import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/server";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { BoardHost } from "../boards/host.ts";
import { createConnectionFile } from "../fleet/runner/connectionFile.ts";
import { startServer, type RunningServer, type ServiceParts } from "../server.ts";
import { loadSignIn } from "../signInConfig.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { TEST_SIGN_IN, withoutProcesses } from "../test/harness.ts";
import { createGithubSsh } from "../test/fakeGithubSsh.ts";
import { testEnv } from "../test/gitEnv.ts";
import { freePort, onFreePort, ownerBrowser, ownerBrowserAt } from "../test/moves.ts";
import { ownFetch } from "../test/ownFetch.ts";
import { softAuthenticator } from "../test/softAuthenticator.ts";
import { createPasskeysService } from "../services/access/passkeys.ts";
import { localCortexConfig, serverConfig } from "../test/serverConfig.ts";
import { sha256 } from "../services/access/credentials.ts";
import { RETURN_KEY_SECRET, keyHashOf } from "./receiver.ts";
import { signInFileEnv } from "./signInFile.ts";
import { FAST_MOVES, cortex, seed, startMove, until, type Browser } from "../test/serverMoves.ts";
import { SERVER_WAIT } from "../test/timeouts.ts";

// Moving a whole Cortex to another one (ADR 0043), with both running for real and the owner's browser in between.

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  await stopServers();
  vi.restoreAllMocks();
});

const byId = (a: string[], b: string[]) => a[0]!.localeCompare(b[0]!);
const states = (server: BoardsServer) => server.host.list().map((b) => b.state);

/** A machine that joined `old` with a runner of its own, which can be off for a while. */
async function joinedMachine(old: BoardsServer, name = "laptop") {
  const { ctx, url } = old.server;
  const config = serverConfig({ role: "runner" });
  const { token } = ctx.services.devices.add({ kind: "runner", name });
  const connection = createConnectionFile(config.homeDir);
  connection.write({ url, token, board: { instanceId: ctx.instanceId, name: "Main" } });
  let runner: RunningServer | null = null;
  const start = async () => {
    runner = await startServer(
      config,
      withoutProcesses({
        log: { warn: () => {}, info: () => {} },
        runnerHost: { outward: { fileCheckMs: 50, retryDelay: () => 100 } },
      }),
    );
    return runner;
  };
  const stop = async () => {
    const running = runner;
    runner = null;
    await running?.close();
  };
  onTestFinished(async () => {
    await stop();
    rmSync(config.homeDir, { recursive: true, force: true });
  });
  const { instanceId } = (await start()).ctx;
  const id = await vi.waitFor(() => {
    const machine = ctx.integrations.fleet.list().machines.find((m) => m.instanceId === instanceId);
    expect(machine?.connection).toBe("connected");
    return machine!.id;
  }, SERVER_WAIT);
  /** Where its runner connects to, and with what. */
  const connects = () => connection.read();
  return { id, instanceId, token, connects, start, stop };
}

describe("moving the whole server to another Cortex", () => {
  it("copies every board, secret and image, archives the old one, and the new one runs once confirmed", async () => {
    const [old, fresh] = await Promise.all([cortex(), cortex()]);
    const { task, second } = await seed(old.now());
    const lost = old.now().server.ctx.services.devices.add({ kind: "runner", name: "lost laptop" });
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);

    const preview = await atOld.json<ServerMovePreview>(`${LOCAL_SERVER_MOVES_PATH}/preview`);
    expect(preview.refusals).toEqual([]);
    expect(preview.counts).toMatchObject({ boards: 2, tasks: 2, images: 1 });

    const started = await startMove(atOld, atNew, fresh.now().server.url);
    expect(started.targetKind).toBe("address");
    const verifying = await until(atOld, "verifying");
    await fresh.restarted();
    expect(verifying.runners).toEqual([expect.objectContaining({ name: "engine", state: "unreached" })]);
    // The one that wasn't told joins the new host by hand.
    expect(verifying.connectCommand).toContain(`connect ${fresh.now().server.url}`);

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
    expect(first.services.tasks.detail(task.id)).toMatchObject({ title: "Do it", mockupFirst: true });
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
    expect(now.host.store.machines.color("m-engine")).toBe(300);
    // What the new Cortex had before is kept apart, not deleted.
    expect(existsSync(join(now.config.homeDir, "server-moves"))).toBe(true);
    // The old host's browser could manage Cortex there, and has no cookie here: the first to sign in here can (ADR 0051).
    const session = await (await ownerBrowser(now)).json<SessionInfo>(SESSION_PATH);
    expect(session).toMatchObject({ canManage: true });

    // Until the owner finishes, they can roll back: no page is told to leave for the new one.
    expect((await atOld.json<BoardList>(BOARDS_PATH)).serverMovedTo).toBeNull();
    const published = vi.spyOn(old.now().host.moving.contextOf(old.now().host.defaultId())!.bus, "publish");
    const done = await atOld.json<ServerMoveView>(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/finish`, {
      method: "POST",
    });
    expect(published).toHaveBeenCalledWith({ type: "boards.changed" });
    expect((await atOld.json<BoardList>(BOARDS_PATH)).serverMovedTo).toBe(now.server.url);
    expect((await atNew.json<BoardList>(BOARDS_PATH)).serverMovedTo ?? null).toBeNull();
    expect(done.stage).toBe("done");
    expect(done.keptUntil).toBeTruthy();
    const current = await atOld.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`);
    expect(current.movedTo?.address).toBe(now.server.url);
    // Revoked here, a device would still work there, where the server runs now.
    const revoke = await atOld.request(`${DEVICES_PATH}/${lost.device.id}`, { method: "DELETE", json: {} });
    expect(revoke.status).toBe(409);
    expect(await revoke.text()).toContain(`moved to ${now.server.url}`);
  }, 30_000);

  it("takes the backup to GitHub along, which goes on from the new host alone", async () => {
    const root = mkdtempSync(join(tmpdir(), `${BRAND.id}-move-backup-`));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const github = createGithubSsh(root);
    github.createRepository("kay/backup");
    const onGithub = { backupSsh: github.ssh, backupFetch: github.fetch };
    const [old, fresh] = await Promise.all([cortex(onGithub), cortex(onGithub)]);
    await seed(old.now());
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const post = { method: "POST", json: {} };
    const key = await atOld.json<DeployKey>("/api/backup/key", { method: "POST", json: { repository: "kay/backup" } });
    github.addKey("kay/backup", key.publicKey);
    const connect = { method: "POST", json: { publicKey: key.publicKey } };
    expect((await atOld.json<Backups>("/api/backup/connect", connect)).status.lastError).toBeNull();

    await startMove(atOld, atNew, fresh.now().server.url);
    await until(atOld, "verifying");
    await fresh.restarted();
    expect((await atOld.request("/api/backup/run", post)).status).toBe(409);
    const url = fresh.now().server.url;
    const { request } = await ownerBrowserAt(url);
    const { repository, status, boards } = (await (await request("/api/backup/run", post)).json()) as Backups;
    expect({ repository, status, boards }).toMatchObject({
      repository: { name: "kay/backup", keyReadable: true },
      status: { lastError: null },
      boards: 2,
    });
    const tree = ["ls-tree", "-d", "--name-only", "main"];
    const folders = execFileSync("git", tree, { cwd: github.folderOf("kay/backup"), encoding: "utf8", env: testEnv() });
    expect(folders.trim().split("\n")).toEqual(["main", "side"]);
  }, 60_000);

  it("goes on from where it was when the Cortex that sends is restarted part way through the copy", async () => {
    // The first part of the copy is held, and never answered: the process that sent it is gone.
    let hold = true;
    let held = false;
    const moveFetch: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (hold && init?.method === "PUT" && /\/server-moves\/[a-z0-9]+\/files\//.test(url)) {
        held = true;
        return new Promise<Response>(() => {});
      }
      return fetch(input, init);
    };
    const fresh = await cortex();
    const sending = await onFreePort((port) =>
      boardsServer({ role: "cortex", signIn: TEST_SIGN_IN, port }, { serverMoveTiming: FAST_MOVES, moveFetch }),
    );
    const { task } = await seed(sending);
    const [atOld, atNew] = await Promise.all([ownerBrowser(sending), ownerBrowser(fresh.now())]);
    const started = await startMove(atOld, atNew, fresh.now().server.url);
    await vi.waitFor(() => expect(held).toBe(true), { timeout: 10_000 });
    expect(sending.host.store.serverMoves.get(started.id)?.data).toMatchObject({ stage: "copying" });

    hold = false;
    const again = await sending.restart({ serverMoveTiming: FAST_MOVES, moveFetch });
    const verifying = await until(atOld, "verifying");
    await fresh.restarted();
    expect(verifying.id).toBe(started.id);
    const first = fresh.now().host.moving.contextOf(fresh.now().host.defaultId())!;
    expect(first.services.tasks.detail(task.id).title).toBe("Do it");
    expect(again.host.list().every((b) => b.state === "archived")).toBe(true);
  }, 30_000);

  it("rolls back: the old one's boards run again, and its machines go back, one that was off meanwhile too", async () => {
    const [old, fresh] = await Promise.all([cortex(), cortex()]);
    await seed(old.now());
    const [laptop, tower] = await Promise.all([joinedMachine(old.now()), joinedMachine(old.now(), "tower")]);
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const [oldUrl, newUrl] = [old.now().server.url, fresh.now().server.url];
    const started = await startMove(atOld, atNew, newUrl);
    const verifying = await until(atOld, "verifying");
    await fresh.restarted();
    expect(verifying.runners).toEqual(
      expect.arrayContaining([laptop, tower].map(({ id }) => expect.objectContaining({ id, state: "moved" }))),
    );
    for (const { connects, token } of [laptop, tower]) expect(connects()).toMatchObject({ url: newUrl, token });

    // One is off when the owner rolls back, so the new host can't tell it then.
    await tower.stop();
    const back = await atOld.json<ServerMoveView>(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/rollback`, {
      method: "POST",
    });
    expect(back.stage).toBe("rolled-back");
    expect([states(old.now()), states(fresh.now())]).toEqual([
      ["open", "open"],
      ["archived", "archived"],
    ]);
    await vi.waitFor(() => expect(laptop.connects()).toMatchObject({ url: oldUrl, token: laptop.token }), SERVER_WAIT);
    expect(tower.connects()).toMatchObject({ url: newUrl });
    // It comes back and connects to the rolled-back host, which still takes it, and sends it back.
    await tower.start();
    await vi.waitFor(() => expect(tower.connects()).toMatchObject({ url: oldUrl, token: tower.token }), SERVER_WAIT);
  }, 60_000);

  it("after Finish, tells a machine that was off during the move where the server went", async () => {
    const [old, fresh] = await Promise.all([cortex(), cortex()]);
    await seed(old.now());
    const laptop = await joinedMachine(old.now());
    // It is off for the whole move, and the owner finishes without it.
    await laptop.stop();

    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const [oldUrl, newUrl] = [old.now().server.url, fresh.now().server.url];
    const started = await startMove(atOld, atNew, newUrl);
    const verifying = await until(atOld, "verifying");
    await fresh.restarted();
    expect(verifying.runners).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: laptop.id, state: "unreached" })]),
    );
    await atOld.json<ServerMoveView>(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/finish`, { method: "POST" });
    expect(laptop.connects()).toMatchObject({ url: oldUrl });

    // It comes back to the old Cortex, whose boards are archived: it still connects, and the sweep sends it on.
    await laptop.start();
    const sender = old.now().host.serverMoves!.sender;
    await vi.waitFor(
      async () => {
        await sender.sweep();
        expect(laptop.connects()).toMatchObject({ url: newUrl, token: laptop.token });
      },
      { ...SERVER_WAIT, interval: 200 },
    );
  }, 60_000);

  it("lets the owner take the server back when the new host goes quiet after the confirm", async () => {
    let clock = Date.now();
    let quiet = false;
    // The confirm never arrives, and the new host doesn't answer again.
    const moveFetch: typeof fetch = async (input, init) => {
      if (String(input instanceof Request ? input.url : input).endsWith("/confirm")) quiet = true;
      if (quiet) throw new TypeError("connect ECONNREFUSED");
      return fetch(input, init);
    };
    const [old, fresh] = await Promise.all([cortex({ moveFetch, now: () => new Date(clock) }), cortex()]);
    await seed(old.now());
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const started = await startMove(atOld, atNew, fresh.now().server.url);
    // Past the new host's restart, to the confirm that never arrives.
    await vi.waitFor(
      async () => {
        const { move } = await atOld.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`);
        if (move?.stage === "waiting")
          await atOld.request(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/retry`, { method: "POST" });
        expect(quiet).toBe(true);
      },
      { timeout: 20_000, interval: 200 },
    );
    await until(atOld, "waiting");
    await fresh.restarted();
    const cancel = () => atOld.request(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/cancel`, { method: "POST", json: {} });

    // It may still be starting: the move waits for it.
    expect((await cancel()).status).toBe(409);
    clock += 6 * 60_000;
    expect((await cancel()).status).toBe(200);
    const { move } = await atOld.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`);
    expect(move).toMatchObject({ stage: "failed" });
    expect(move?.error).toContain("took the server back here");
    expect(
      old
        .now()
        .host.list()
        .every((b) => b.state === "open"),
    ).toBe(true);
  }, 45_000);

  it("ends a roll back the owner asked for once the new host is gone or no longer knows the move, and not before", async () => {
    // Rebuilt empty, the new host answers 401 or 404: it knows neither the move nor its credential.
    let there: "answers" | "refuses the roll back" | "is gone" | 401 | 404 = "answers";
    const moveFetch: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (there === "is gone" || (there === "refuses the roll back" && url.endsWith("/rollback"))) {
        throw new TypeError("connect ECONNREFUSED");
      }
      if (typeof there === "number") {
        return Response.json({ error: { code: "GONE", message: "No such move" } }, { status: there });
      }
      return fetch(input, init);
    };
    const [old, fresh] = await Promise.all([cortex({ moveFetch }), cortex()]);
    await seed(old.now());
    const lost = old.now().server.ctx.services.devices.add({ kind: "runner", name: "lost laptop" });
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const started = await startMove(atOld, atNew, fresh.now().server.url);
    await until(atOld, "verifying");
    await fresh.restarted();
    const post = (what: string) =>
      atOld.request(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/${what}`, { method: "POST", json: {} });

    there = "refuses the roll back";
    expect((await post("rollback")).status).toBe(200);
    await until(atOld, "rolling-back");
    const tooSoon = await post("cancel");
    expect(tooSoon.status).toBe(409);
    expect(await tooSoon.text()).toContain("answers");
    // The server is coming back here, so a revoke here is the one that counts.
    expect((await atOld.request(`${DEVICES_PATH}/${lost.device.id}`, { method: "DELETE", json: {} })).status).toBe(204);

    const { store } = old.now().host;
    const rollingBack = store.serverMoves.get(started.id)!;
    const errors: string[] = [];
    for (const gone of ["is gone", 401, 404] as const) {
      there = gone;
      store.write(() => store.serverMoves.put(rollingBack));
      await until(atOld, "rolling-back");
      const ended = await post("cancel");
      const { move } = await atOld.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`);
      // The server runs here again, and can be moved again.
      expect({
        gone,
        status: ended.status,
        stage: move?.stage,
        boards: states(old.now()),
        leaving: old.now().host.serverMoves!.leaving(),
      }).toEqual({ gone, status: 200, stage: "failed", boards: ["open", "open"], leaving: false });
      errors.push(move!.error!);
    }
    expect(errors[0]).toContain("stop it there");
  }, 45_000);

  it("keeps rolling back once a device was revoked here, rather than go on at the new host without the revoke", async () => {
    let refuse = true;
    let gate: Promise<void> = Promise.resolve();
    // The new host answers, but refuses the roll back for now: work under way there, say.
    const moveFetch: typeof fetch = async (input, init) => {
      if (refuse && String(input instanceof Request ? input.url : input).endsWith("/rollback")) {
        await gate;
        return Response.json({ error: { code: "CONFLICT", message: "Agents are at work" } }, { status: 409 });
      }
      return fetch(input, init);
    };
    const [old, fresh] = await Promise.all([cortex({ moveFetch }), cortex()]);
    await seed(old.now());
    const lost = old.now().server.ctx.services.devices.add({ kind: "runner", name: "lost laptop" });
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const started = await startMove(atOld, atNew, fresh.now().server.url);
    await until(atOld, "verifying");
    await fresh.restarted();
    const post = (what: string) =>
      atOld.request(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/${what}`, { method: "POST", json: {} });

    // Refused with nothing revoked, a revoke of no device asked meanwhile: the move goes on at the new host, as before.
    let answer: () => void = () => {};
    gate = new Promise((resolve) => (answer = resolve));
    const first = post("rollback");
    await until(atOld, "rolling-back");
    expect((await atOld.request(`${DEVICES_PATH}/nosuchdevice00000`, { method: "DELETE", json: {} })).status).toBe(404);
    answer();
    expect((await first).status).toBe(200);
    await until(atOld, "verifying");

    // Refused once a device was revoked here: it stays rolling back, and does once the new host lets it.
    gate = new Promise((resolve) => (answer = resolve));
    const asked = post("rollback");
    await until(atOld, "rolling-back");
    expect((await atOld.request(`${DEVICES_PATH}/${lost.device.id}`, { method: "DELETE", json: {} })).status).toBe(204);
    answer();
    expect((await asked).status).toBe(200);
    await vi.waitFor(async () => {
      const { move } = await atOld.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`);
      expect(move?.error).toBeTruthy();
    }, SERVER_WAIT);
    const { move } = await atOld.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`);
    expect(move).toMatchObject({ stage: "rolling-back" });
    expect(move?.error).toContain("revoked here");
    refuse = false;
    old.now().host.serverMoves!.sender.retry(started.id);
    await until(atOld, "rolled-back");
  }, 45_000);

  it("shuts every credential that came with the copy out of it at a roll back, on each host it rolled back from", async () => {
    const [a, b, c] = await Promise.all([cortex(), cortex(), cortex()]);
    await seed(a.now());
    // An app the owner connected, which reads the board with its own credential, and the owner's only passkey.
    const app = a.now().server.ctx.services.devices.add({ kind: "client", name: "lost phone" });
    a.now().host.store.write(() =>
      a.now().host.store.passkeys.insert({
        id: "passkey-1",
        credentialId: "credential-1",
        publicKey: "key",
        counter: 0,
        transports: [],
        name: "Laptop",
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
      }),
    );
    // A setup link made where the server ran, which came with the copy too.
    const linkFromA = createPasskeysService(
      { server: a.now().host.store, now: () => new Date() },
      { rpName: BRAND.name },
    ).issueSetupCode();
    const atA = await ownerBrowser(a.now());
    const read = async (url: string, token: string, board = "") =>
      (await ownFetch(`${url}${board}/api/projects`, { headers: { authorization: `Bearer ${token}` } })).status;
    const machines = [a.now().server.ctx.services.devices.add({ kind: "runner", name: "laptop" }).device.id];

    const outOf = (id: string) => join(a.now().config.homeDir, "server-moves", id, "out");
    const rollBackFrom = async (to: Awaited<ReturnType<typeof cortex>>) => {
      const started = await startMove(atA, await ownerBrowser(to.now()), to.now().server.url);
      await until(atA, "verifying");
      await to.restarted();
      // The copy sent has no move's key in it, though the move here still has one.
      expect((a.now().host.store.serverMoves.get(started.id)!.data as { key?: string }).key).toBeTruthy();
      const sent = new DatabaseSync(join(outOf(started.id), "server.sqlite"), { readOnly: true });
      const keys = sent.prepare("SELECT json_extract(data_json, '$.key') AS key FROM server_moves").all();
      sent.close();
      expect(keys.length).toBeGreaterThan(0);
      expect(keys.every((row) => row.key === null)).toBe(true);
      // What came with the copy opens it until the roll back; the owner signs in there too, a device of its own.
      const url = to.now().server.url;
      expect(await read(url, app.token)).toBe(200);
      const there = await ownerBrowser(to.now());
      expect((await there.request("/api/projects")).status).toBe(200);
      const asked = await atA.request(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/rollback`, {
        method: "POST",
        json: {},
      });
      expect(asked.status).toBe(200);
      await until(atA, "rolled-back");
      // Nothing of the copy stays here, and the new host's answer to it again says no more than that it rolled back.
      expect(existsSync(outOf(started.id))).toBe(false);
      const receiving = to.now().host.store.serverMoves.all("to")[0]!;
      expect(to.now().host.serverMoves!.receiver.status(receiving)).toMatchObject({
        state: "rolled-back",
        runners: [],
        ownerSignedIn: false,
      });
      return { there, id: started.id };
    };
    const { there: atB, id: toB } = await rollBackFrom(b);
    const { there: atC } = await rollBackFrom(c);
    // A copy a stop left behind goes as the server starts again.
    mkdirSync(outOf(toB), { recursive: true });
    a.now().host.serverMoves!.sender.resume();
    expect(existsSync(outOf(toB))).toBe(false);

    const board = `/b/${a.now().host.defaultId()}`;
    for (const host of [b, c]) {
      const { url } = host.now().server;
      // The archived copy refuses what came with it, at the server's address and the board's.
      expect([await read(url, app.token), await read(url, app.token, board)]).toEqual([401, 401]);
      const left = host.now().host.store;
      // Only what was made there, and the machines' own, which a roll back sends back to the old host from here.
      expect(left.devices.list().filter((d) => d.kind !== "runner" && d.id === app.device.id)).toEqual([]);
      expect(machines.every((id) => left.devices.get(id) !== null)).toBe(true);
      expect(left.passkeys.count()).toBe(0);
      expect(
        createPasskeysService({ server: left, now: () => new Date() }, { rpName: BRAND.name }).setupCodeLive(linkFromA),
      ).toBe(false);
    }
    // Who signed in there before the roll back still reads it, and the owner signs in there again.
    expect((await atB.request("/api/projects")).status).not.toBe(401);
    expect((await atC.request("/api/projects")).status).not.toBe(401);
    const again = await ownerBrowser(b.now());
    expect((await again.request("/api/projects")).status).not.toBe(401);
    // Where the server runs, the app works until it is revoked there, and nothing needs sending on.
    expect(await read(a.now().server.url, app.token)).toBe(200);
    expect((await atA.request(`${DEVICES_PATH}/${app.device.id}`, { method: "DELETE", json: {} })).status).toBe(204);
    expect(await read(a.now().server.url, app.token)).toBe(401);
  }, 90_000);

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "starts with a sent copy it can't remove, and removes it at a sweep",
    async () => {
      const [old, fresh] = await Promise.all([cortex(), cortex()]);
      await seed(old.now());
      const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
      const started = await startMove(atOld, atNew, fresh.now().server.url);
      await until(atOld, "verifying");
      await fresh.restarted();
      await atOld.json<ServerMoveView>(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/rollback`, { method: "POST" });
      await until(atOld, "rolled-back");
      // A copy a stop left behind, in a folder that can't be emptied: logged, and the server starts.
      const out = join(old.now().config.homeDir, "server-moves", started.id, "out");
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "server.sqlite"), "");
      chmodSync(out, 0o500);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const sender = old.now().host.serverMoves!.sender;
      try {
        expect(() => sender.resume()).not.toThrow();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(out));
      } finally {
        chmodSync(out, 0o700);
      }
      await sender.sweep();
      expect(existsSync(out)).toBe(false);
    },
    60_000,
  );

  it("changes nothing on the new host when it refuses a roll back, and finishes one a stop cut short", async () => {
    const [old, fresh] = await Promise.all([cortex(), cortex()]);
    const { task } = await seed(old.now());
    const app = old.now().server.ctx.services.devices.add({ kind: "client", name: "phone" });
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const started = await startMove(atOld, atNew, fresh.now().server.url);
    await until(atOld, "verifying");
    await fresh.restarted();
    let there = fresh.now();
    const url = there.server.url;
    const read = async () =>
      (await ownFetch(`${url}/api/projects`, { headers: { authorization: `Bearer ${app.token}` } })).status;
    expect(await read()).toBe(200);
    const passkeySetup = there.host.store.passkeys.setupCodeWaiting(new Date().toISOString());

    // An agent at work on the new host: its receiver refuses, before it changes anything.
    const ctx = there.host.moving.contextOf(there.host.defaultId())!;
    const session = ctx.services.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: "6f1c2a52-8a43-4d0e-9a35-0d4b5e2f7c11", cwd: "/work" } },
      "claude-code",
    );
    const post = (what: string) =>
      atOld.request(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/${what}`, { method: "POST", json: {} });
    expect((await post("rollback")).status).toBe(200);
    const { move } = await atOld.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`);
    expect(move).toMatchObject({ stage: "verifying" });
    expect(move?.error).toMatch(/can't roll back now/);
    expect(await read()).toBe(200);
    expect(there.host.list().every((b) => b.state === "open")).toBe(true);
    expect(["arrived", "on"]).toContain(there.host.store.serverMoves.all("to")[0]!.state);
    expect(there.host.store.passkeys.setupCodeWaiting(new Date().toISOString())).toBe(passkeySetup);

    // The work ends, and the roll back is taken there; a stop cuts it short before the rest.
    ctx.services.links.remove(session.id, "claude-code");
    const receiving = there.host.store.serverMoves.all("to")[0]!;
    await there.host.moving.leaveAll(
      there.host.list().map((b) => b.id),
      { to: old.now().server.url },
      () => there.host.store.serverMoves.put({ ...receiving, state: "rolling-back" }),
    );
    there = await there.restart();
    // Started again, it finishes by itself: the copy is shut, and the old Cortex's roll back is answered as done.
    await vi.waitFor(
      () => expect(there.host.store.serverMoves.all("to").map((m) => m.state)).toEqual(["rolled-back"]),
      SERVER_WAIT,
    );
    expect(await read()).toBe(401);
    expect((await post("rollback")).status).toBe(200);
    await until(atOld, "rolled-back");
  }, 60_000);

  it("lets the owner back into a rolled-back copy with a setup link made there, and with nothing else", async () => {
    let origin = "";
    const there = await onFreePort((port) => {
      origin = `http://127.0.0.1:${port}`;
      return boardsServer({
        role: "cortex",
        port,
        signIn: { provider: { kind: "passkey" }, ownerEmail: "", origin, cookieSecret: "a cookie secret for tests" },
      });
    });
    // A move that rolled back an hour ago, which shut every passkey that came with the copy out: nobody is enrolled.
    const at = new Date().toISOString();
    there.host.store.write(() =>
      there.host.store.serverMoves.put({
        id: "moveback0000000a",
        side: "to",
        state: "rolled-back",
        keyHash: "key-hash",
        returnKeyHash: null,
        data: { from: "https://old.example", by: null, copyUntil: at, finishBy: at, rolledBackAt: at },
        createdAt: at,
        updatedAt: at,
      }),
    );
    expect(there.host.store.passkeys.count()).toBe(0);
    const cookies = new Map<string, string>();
    const request = async (path: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      headers.set("origin", origin);
      if (cookies.size > 0) headers.set("cookie", [...cookies].map(([n, v]) => `${n}=${v}`).join("; "));
      const res = await ownFetch(`${origin}${path}`, { ...init, headers });
      for (const line of res.headers.getSetCookie()) {
        const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
        cookies.set(name!, value!);
      }
      return res;
    };
    const options = (code: string) =>
      request(PASSKEY_NEW_OPTIONS_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
      });
    const passkeys = createPasskeysService({ server: there.host.store, now: () => new Date() }, { rpName: BRAND.name });

    // No link, or one that isn't live: refused as before.
    expect((await options("")).status).toBe(409);
    expect((await options("not-a-code")).status).toBe(403);
    // A link the sign-in command made there: checked when asked, and used up when the passkey is added.
    const code = passkeys.issueSetupCode();
    const asked = await options(code);
    expect(asked.status).toBe(200);
    const made = softAuthenticator().create((await asked.json()) as PublicKeyCredentialCreationOptionsJSON, origin);
    const added = await request(PASSKEY_NEW_PATH, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ response: JSON.stringify(made), name: "Laptop", code }).toString(),
    });
    expect(added.status).toBe(302);
    expect(there.host.store.passkeys.count()).toBe(1);
    expect((await options(code)).status).toBe(409);
    cookies.clear();
    expect((await options(code)).status).toBe(403);
  }, 30_000);

  it("changes nothing on the new host with the key of a move that was cancelled", async () => {
    const [old, fresh] = await Promise.all([cortex(), cortex()]);
    await seed(old.now());
    const mine = fresh.now().server.ctx.services.devices.add({ kind: "client", name: "the new host's app" });
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const started = await startMove(atOld, atNew, fresh.now().server.url);
    const { key, remoteId } = old.now().host.store.serverMoves.get(started.id)!.data as {
      key?: string;
      remoteId?: string;
    };
    expect(key).toBeTruthy();
    await atOld.request(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/cancel`, { method: "POST", json: {} });
    await until(atOld, "cancelled");
    const before = fresh.now().host.store.devices.list();

    const rolledBack = await ownFetch(
      `${fresh.now().server.url}${SERVER_MOVES_PATH}/${remoteId ?? started.id}/rollback`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ revoked: [{ kind: "device", id: mine.device.id }] }),
      },
    );
    expect(rolledBack.status).toBe(409);
    expect(fresh.now().host.store.devices.list()).toEqual(before);
    const reads = await ownFetch(`${fresh.now().server.url}/api/projects`, {
      headers: { authorization: `Bearer ${mine.token}` },
    });
    expect(reads.status).toBe(200);
  }, 45_000);

  it("doesn't take the server back while an attempt is confirming the new host", async () => {
    let clock = Date.now();
    let mode: "pass" | "quiet" | "hold" = "pass";
    let held: (() => void) | null = null;
    let isHolding = () => {};
    const holding = new Promise<void>((resolve) => (isHolding = resolve));
    // Quiet from the commit on, then one attempt's call waits while the owner cancels; any other call meanwhile fails.
    const moveFetch: typeof fetch = async (input, init) => {
      if (mode === "hold" && !held) {
        const gate = new Promise<void>((resolve) => (held = resolve));
        isHolding();
        await gate;
        return fetch(input, init);
      }
      if (mode !== "pass") throw new TypeError("connect ECONNREFUSED");
      const res = await fetch(input, init);
      if (String(input instanceof Request ? input.url : input).endsWith("/commit")) mode = "quiet";
      return res;
    };
    const [old, fresh] = await Promise.all([cortex({ moveFetch, now: () => new Date(clock) }), cortex()]);
    await seed(old.now());
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const started = await startMove(atOld, atNew, fresh.now().server.url);
    await until(atOld, "waiting");
    await fresh.restarted();

    mode = "hold";
    clock += 6 * 60_000;
    await atOld.request(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/retry`, { method: "POST" });
    await holding;
    const cancelled = atOld.request(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/cancel`, { method: "POST", json: {} });
    await new Promise((resolve) => setTimeout(resolve, 200));
    mode = "pass";
    held!();

    // The attempt found the new host on the copy and confirmed it: the owner rolls back from there instead.
    expect((await cancelled).status).toBe(409);
    await until(atOld, "verifying");
    expect(
      old
        .now()
        .host.list()
        .every((b) => b.state !== "open"),
    ).toBe(true);
  }, 45_000);

  it("changes no device and turns no board on, nor makes or moves one, where the server leaves, there or as it rolls back", async () => {
    let release = () => {};
    let holding = () => {};
    const held = new Promise<void>((resolve) => (holding = resolve));
    const go = new Promise<void>((resolve) => (release = resolve));
    let once = false;
    // The copy waits at its first part, while the owner tries everything here.
    const moveFetch: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!once && init?.method === "PUT" && /\/files\/\d+\/\d+$/.test(url)) {
        once = true;
        holding();
        await go;
      }
      return fetch(input, init);
    };
    const [old, fresh] = await Promise.all([cortex({ moveFetch }), cortex()]);
    const { second } = await seed(old.now());
    const lost = old.now().server.ctx.services.devices.add({ kind: "runner", name: "lost laptop" });
    // A board archived before the move comes along archived, with no move's mark: a restore the page offers.
    const shelved = await old.now().host.create({ name: "Shelved", color: 100 });
    await old.now().host.archive(shelved.id);
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const started = await startMove(atOld, atNew, fresh.now().server.url);

    /** That no board goes on or is made at `at`, saying `why`. */
    const boardsRefused = async (at: Browser, server: BoardsServer, why: string) => {
      const ids = server.host.list().map((b) => b.id);
      expect(ids).toContain(shelved.id);
      for (const id of ids) {
        const restore = await at.request(`/api/boards/${id}/restore`, { method: "POST", json: {} });
        expect(restore.status).toBe(409);
        expect(await restore.text()).toContain(why);
      }
      const made = await at.request("/api/boards", { method: "POST", json: { name: "New one", color: 10 } });
      expect(made.status).toBe(409);
      expect(server.host.all().map((b) => b.state)).toEqual(["archived", "archived", "archived"]);
    };
    const revokeRefused = async () => {
      const revoke = await atOld.request(`${DEVICES_PATH}/${lost.device.id}`, { method: "DELETE", json: {} });
      expect(revoke.status).toBe(409);
      expect(await revoke.text()).toContain(`moving to ${fresh.now().server.url}`);
    };
    await held;
    await boardsRefused(atOld, old.now(), "moving to");
    await revokeRefused();
    // Nor does a project move start, which would be stopped half done as its boards went read-only.
    const project = old.now().server.ctx.services.projects.list()[0]!;
    await expect(
      old.now().host.projectMoves.move(old.now().host.defaultId(), {
        projectId: project.id,
        to: { board: second.id },
        into: null,
      }),
    ).rejects.toThrow(/server is moving/);
    expect(old.now().host.store.projectMoves.open()).toEqual([]);
    release();
    await until(atOld, "verifying");
    await fresh.restarted();
    await revokeRefused();
    expect((await atOld.request(DEVICES_PATH)).status).toBe(200);
    expect(old.now().host.store.devices.get(lost.device.id)).not.toBeNull();

    const there = fresh.now();
    const atThere = await ownerBrowser(there);
    // The machine that came with the copy is connected there, and holds its answer to being sent back.
    const engine = there.host.store.machines.all().find((m) => m.name === "engine")!;
    there.host.store.write(() =>
      there.host.store.machines.put({ ...engine, routes: [{ kind: "socket", deviceId: "d-engine" }] }),
    );
    let asked = () => {};
    let answer = () => {};
    const isAsked = new Promise<void>((resolve) => (asked = resolve));
    const answered = new Promise<void>((resolve) => (answer = resolve));
    vi.spyOn(there.host.scope(there.host.defaultId()).machines.connections, "request").mockImplementation(async () => {
      asked();
      await answered;
      return new Response(null, { status: 200 });
    });
    const rolling = atOld.request(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/rollback`, { method: "POST", json: {} });
    await isAsked;
    expect(there.host.store.serverMoves.all("to").map((m) => m.state)).toEqual(["rolling-back"]);
    await boardsRefused(atThere, there, "rolls back to");
    // Nor does a setup link made here count yet: those that came with the copy are only shut out at the end.
    expect(there.host.serverMoves!.devicesRefusal("setup")).toMatch(/moved back to/);
    answer();
    expect((await rolling).status).toBe(200);
    await vi.waitFor(
      () => expect(there.host.store.serverMoves.all("to").map((m) => m.state)).toEqual(["rolled-back"]),
      SERVER_WAIT,
    );
    expect(there.host.serverMoves!.devicesRefusal("setup")).toBeNull();
    // Rolled back, the owner may turn one on here, knowing a copy runs there.
    const restored = await atThere.request(`/api/boards/${shelved.id}/restore`, { method: "POST", json: {} });
    expect(restored.status).toBe(200);
  }, 60_000);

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

  it("starts one move at a time, which only a start that names it and works replaces, its owner's yes then too late", async () => {
    // Replies held on the way, in the order the last race needs.
    const holds = new Map<string, (() => void) | null>();
    const moveFetch: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      for (const path of holds.keys()) {
        if (url.endsWith(path)) await new Promise<void>((go) => holds.set(path, go));
      }
      return fetch(input, init);
    };
    const isHeld = (path: string) => vi.waitFor(() => expect(holds.get(path)).toBeTruthy(), SERVER_WAIT);
    const [hello, keyExchange] = ["/server-moves/hello", "/auth/server-move/key"];
    const [old, ...others] = await Promise.all([cortex({ moveFetch }), cortex(), cortex()]);
    await seed(old.now());
    const atOld = await ownerBrowser(old.now());
    const start = (url: string, replace?: string) =>
      atOld.request(LOCAL_SERVER_MOVES_PATH, {
        method: "POST",
        json: { target: { kind: "address", url }, ...(replace ? { replace } : {}) },
      });
    const current = async () => (await atOld.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`)).move!;

    // Two at once: one waits for its owner, the other is refused though the first still waited for a hello.
    const both = await Promise.all(others.map((other) => start(other.now().server.url)));
    expect(both.map((res) => res.status).toSorted((a, b) => a - b)).toEqual([201, 409]);
    const won = both.findIndex((res) => res.status === 201);
    const first = (await both[won]!.json()) as StartedServerMove;
    const waiting = { id: first.move.id, stage: "allowing" };
    expect(await current()).toMatchObject(waiting);

    // Another window, which read "no move" before this one started, doesn't cancel the move it never saw.
    const elsewhere = others[1 - won]!.now().server.url;
    const unseen = await start(elsewhere);
    expect(unseen.status).toBe(409);
    expect(await unseen.text()).toContain("waiting");
    // Nor does one naming another move, nor one that fails: a typo, and an address where nothing answers.
    expect((await start(elsewhere, "not-that-move")).status).toBe(409);
    expect((await start("cortex.example", first.move.id)).status).toBe(400);
    expect((await start("http://127.0.0.1:1", first.move.id)).status).toBe(409);
    expect(await current()).toMatchObject(waiting);

    // The owner allows it at the new Cortex, and before the browser is back starts again in place of it.
    const fields = Object.fromEntries(new URL(first.allowUrl!).searchParams);
    const allowed = await (
      await ownerBrowser(others[won]!.now())
    ).request("/auth/server-move", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...fields, decision: "allow" }).toString(),
    });
    const back = new URL(allowed.headers.get("location")!);
    holds.set(hello, null);
    const replacing = start(elsewhere, first.move.id);
    await isHeld(hello);
    holds.set(keyExchange, null);
    const landed = atOld.request(`${back.pathname}${back.search}`);
    await isHeld(keyExchange);
    holds.get(hello)!();
    const replaced = await replacing;
    expect(replaced.status).toBe(201);
    holds.get(keyExchange)!();
    expect(await (await landed).text()).toContain("The move was cancelled");

    const moves = old.now().host.store.serverMoves;
    expect(moves.get(first.move.id)?.state).toBe("cancelled");
    const { move: second } = (await replaced.json()) as StartedServerMove;
    const live = moves.all("from").filter((m) => !["cancelled", "failed", "done"].includes(m.state));
    expect(live.map((m) => [m.id, m.state])).toEqual([[second.id, "allowing"]]);
  }, 45_000);
});

describe("moving back", () => {
  it("brings the server back to the Cortex it left within the week and no later, with what changed since", async () => {
    let clock = Date.now();
    const overrides = { now: () => new Date(clock) };
    const [old, fresh] = await Promise.all([cortex(overrides), cortex(overrides)]);
    const { task } = await seed(old.now());
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const started = await startMove(atOld, atNew, fresh.now().server.url);
    await until(atOld, "verifying");
    await fresh.restarted();
    await atOld.json<ServerMoveView>(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/finish`, { method: "POST" });

    // The new host runs on the copy, whose devices are the old one's: the owner signs in there again.
    const there = await ownerBrowser(fresh.now());
    const arrived = await there.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`);
    expect(arrived.arrived).toMatchObject({ from: old.now().server.url, canMoveBack: true, canDeleteOld: false });
    const preview = await there.json<ServerMovePreview>(`${LOCAL_SERVER_MOVES_PATH}/preview`);
    expect(preview.back).toMatchObject({ address: old.now().server.url });
    // Not once the week is over.
    const inTheWeek = clock;
    clock += 8 * 24 * 60 * 60_000;
    const late = await ownerBrowser(fresh.now());
    const over = await late.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`);
    expect(over.arrived).toMatchObject({ canMoveBack: false });
    expect((await late.json<ServerMovePreview>(`${LOCAL_SERVER_MOVES_PATH}/preview`)).back).toBeNull();
    const tooLate = await late.request(LOCAL_SERVER_MOVES_PATH, { method: "POST", json: { target: { kind: "back" } } });
    expect(tooLate.status).toBe(409);
    clock = inTheWeek;
    const moving = fresh.now().host.moving.contextOf(fresh.now().host.defaultId())!;
    moving.services.tasks.update(task.id, { title: "Changed on the new host" }, "owner");

    // A first try the owner cancels: Move back is still open after it, with the same return key.
    const first = await there.json<StartedServerMove>(LOCAL_SERVER_MOVES_PATH, {
      method: "POST",
      json: { target: { kind: "back" } },
    });
    await there.json<ServerMoveView>(`${LOCAL_SERVER_MOVES_PATH}/${first.move.id}/cancel`, { method: "POST" });
    await until(there, "cancelled");
    expect(
      old
        .now()
        .host.list()
        .every((b) => b.state === "archived"),
    ).toBe(true);

    const back = await there.json<StartedServerMove>(LOCAL_SERVER_MOVES_PATH, {
      method: "POST",
      json: { target: { kind: "back" } },
    });
    // The return key is the yes: nothing to allow in a browser.
    expect(back.allowUrl).toBeNull();
    expect(back.move.targetKind).toBe("back");
    await until(there, "verifying");
    await old.restarted();
    const done = await there.json<ServerMoveView>(`${LOCAL_SERVER_MOVES_PATH}/${back.move.id}/finish`, {
      method: "POST",
    });
    expect(done.stage).toBe("done");

    const home = old.now();
    expect(home.host.list().every((b) => b.state === "open")).toBe(true);
    const ctx = home.host.moving.contextOf(home.host.defaultId())!;
    expect(ctx.services.tasks.detail(task.id).title).toBe("Changed on the new host");
    expect(
      fresh
        .now()
        .host.list()
        .every((b) => b.state === "archived"),
    ).toBe(true);
  }, 45_000);

  it("leaves the backup it had before the move alone when that goes to another repository since", async () => {
    const root = mkdtempSync(join(tmpdir(), `${BRAND.id}-move-backup-`));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const github = createGithubSsh(root);
    const onGithub = { backupSsh: github.ssh, backupFetch: github.fetch };
    const git = (repository: string, ...args: string[]) =>
      execFileSync("git", args, { cwd: github.folderOf(repository), encoding: "utf8", env: testEnv() })
        .trim()
        .split("\n");
    const connect = async (at: Browser, repository: string) => {
      github.createRepository(repository);
      const { publicKey } = await at.json<DeployKey>("/api/backup/key", { method: "POST", json: { repository } });
      github.addKey(repository, publicKey);
      const backups = await at.json<Backups>("/api/backup/connect", { method: "POST", json: { publicKey } });
      expect(backups.status.lastError).toBeNull();
    };
    const [old, fresh] = await Promise.all([cortex(onGithub), cortex(onGithub)]);
    const { second } = await seed(old.now());
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    await connect(atOld, "kay/first");
    const started = await startMove(atOld, atNew, fresh.now().server.url);
    await until(atOld, "verifying");
    await fresh.restarted();
    await atOld.json(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/finish`, { method: "POST" });

    const there = await ownerBrowser(fresh.now());
    const side = `/api/boards/${second.id}`;
    expect((await there.request(`${side}/archive`, { method: "POST", json: {} })).ok).toBe(true);
    expect((await there.request(side, { method: "DELETE", json: { name: "Side" } })).ok).toBe(true);
    await connect(there, "kay/second");
    expect(git("kay/second", "ls-tree", "-d", "--name-only", "main")).toEqual(["main"]);
    const back = await there.json<StartedServerMove>(LOCAL_SERVER_MOVES_PATH, {
      method: "POST",
      json: { target: { kind: "back" } },
    });
    await until(there, "verifying");
    await old.restarted();
    await there.json(`${LOCAL_SERVER_MOVES_PATH}/${back.move.id}/finish`, { method: "POST" });

    // The clone it left is of the first repository, with the board that was deleted since.
    const home = await ownerBrowser(old.now());
    const listed = await home.json<BackedUpBoard[]>("/api/backup/boards");
    expect(listed.map((board) => board.folder)).toEqual(["main"]);
    const { status } = await home.json<Backups>("/api/backup/run", { method: "POST", json: {} });
    expect(status.lastError).toBeNull();
    expect(git("kay/second", "ls-tree", "-d", "--name-only", "main")).toEqual(["main"]);
    const first = git("kay/first", "rev-list", "main");
    expect(git("kay/second", "rev-list", "main").filter((commit) => first.includes(commit))).toEqual([]);
  }, 60_000);

  it("moving back to a machine's own Cortex keeps its runner here until Finish, so verify and Roll back reach it", async () => {
    const quiet = withoutProcesses({
      log: { warn: () => {}, info: () => {} },
      runnerHost: { outward: { fileCheckMs: 50, retryDelay: () => 100 } },
    });
    // The machine: its Cortex, with this computer's runner inside it, and its service's runner once that Cortex stops.
    const cortexHome = mkdtempSync(join(tmpdir(), `${BRAND.id}-cortex-`));
    const runnerHome = mkdtempSync(join(tmpdir(), `${BRAND.id}-runner-`));
    let cortexPort = 0;
    const local = (runner: boolean) =>
      localCortexConfig(
        { homeDir: cortexHome, dbPath: join(cortexHome, "data.sqlite"), port: cortexPort },
        { runner, runnerHome },
      );
    let machineCortex: RunningServer | null = await onFreePort((port) => {
      cortexPort = port;
      return startServer(local(true), quiet);
    });
    let serviceRunner = null as RunningServer | null;
    const service: ServiceParts = {
      runner: () => null,
      cortexConfig: () => local(false),
      // As the supervisor does: the runner stops, and the Cortex starts on the copy with the runner inside it.
      switchToCortex: () => {
        void (async () => {
          await serviceRunner?.close();
          serviceRunner = null;
          machineCortex = await startServer(local(true), quiet);
        })();
      },
    };
    machineCortex.onServerMove({
      stopsAfterMove: true,
      // As the supervisor does once the server moved away: the Cortex stops and the runner runs alone.
      stopHere: () => {
        void (async () => {
          await machineCortex?.close();
          machineCortex = null;
          serviceRunner = await startServer(serverConfig({ role: "runner", homeDir: runnerHome }), quiet, service);
        })();
      },
    });
    const ctx = machineCortex.ctx;
    const project = ctx.services.projects.create({ title: "App" });
    ctx.services.tasks.create({ projectId: project.id, title: "Do it", manual: true });
    await vi.waitFor(() => expect(ctx.integrations.fleet.list().machines).toHaveLength(1), { timeout: 10_000 });
    // `local`: whoever is at this computer is the owner.
    const atMachine = {
      request: (path: string, init: RequestInit & { json?: unknown } = {}) => {
        const { json, ...rest } = init;
        return ownFetch(new URL(path, machineCortex!.url), {
          ...rest,
          headers: { origin: machineCortex!.url, "content-type": "application/json", accept: "application/json" },
          ...(json === undefined ? {} : { body: JSON.stringify(json) }),
        });
      },
      json: async <T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> => {
        const res = await atMachine.request(path, init);
        if (!res.ok) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
        return (await res.json()) as T;
      },
    };

    // The server moves from the machine to a Cortex of its own, and the machine's runner follows it there.
    const elsewhere = await cortex();
    const started = await startMove(atMachine, await ownerBrowser(elsewhere.now()), elsewhere.now().server.url);
    await until(atMachine, "verifying");
    await elsewhere.restarted();
    await atMachine.json<ServerMoveView>(`${LOCAL_SERVER_MOVES_PATH}/${started.id}/finish`, { method: "POST" });
    await vi.waitFor(() => expect(serviceRunner).not.toBeNull(), { timeout: 10_000 });
    expect(createConnectionFile(runnerHome).read()).toMatchObject({ url: elsewhere.now().server.url });

    // Back to the machine's Cortex, which only its runner reaches.
    const there = await ownerBrowser(elsewhere.now());
    await vi.waitFor(
      async () => {
        const preview = await there.json<ServerMovePreview>(`${LOCAL_SERVER_MOVES_PATH}/preview`);
        expect(preview.back).toBeTruthy();
      },
      { timeout: 10_000 },
    );
    const back = await there.json<StartedServerMove>(LOCAL_SERVER_MOVES_PATH, {
      method: "POST",
      json: { target: { kind: "back" } },
    });
    const verifying = await until(there, "verifying");
    expect(verifying.error).toBeNull();
    // Its runner is still connected here: it is the way to that Cortex until the owner finishes or rolls back.
    expect(createConnectionFile(runnerHome).read()).toMatchObject({ url: elsewhere.now().server.url });

    await there.json<ServerMoveView>(`${LOCAL_SERVER_MOVES_PATH}/${back.move.id}/rollback`, { method: "POST" });
    await until(there, "rolled-back");
    expect(
      elsewhere
        .now()
        .host.list()
        .every((b) => b.state === "open"),
    ).toBe(true);

    await machineCortex?.close();
    await serviceRunner?.close();
    rmSync(cortexHome, { recursive: true, force: true });
    rmSync(runnerHome, { recursive: true, force: true });
  }, 60_000);

  it("still opens when the answer to the confirm was lost", async () => {
    let lost = 0;
    const moveFetch: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      // The new host confirms and turns on, but the answer never reaches the old one, which asks again.
      if (lost === 0 && String(input instanceof Request ? input.url : input).endsWith("/confirm")) {
        lost += 1;
        throw new TypeError("socket hang up");
      }
      return res;
    };
    const [old, fresh] = await Promise.all([cortex({ moveFetch }), cortex()]);
    await seed(old.now());
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const started = await startMove(atOld, atNew, fresh.now().server.url);
    await until(atOld, "verifying");
    await fresh.restarted();
    expect(lost).toBe(1);

    // The return key the new host keeps is the one the old host will take.
    const kept = fresh.now().host.contexts()[0]!.services.serverSecrets.get(RETURN_KEY_SECRET);
    expect(kept?.state).toBe("ok");
    const value = kept?.state === "ok" ? kept.value : "";
    expect(old.now().host.store.serverMoves.get(started.id)?.returnKeyHash).toBe(keyHashOf(value));
  }, 45_000);
});

describe("moving a server with a machine that a new install took the place of", () => {
  it("counts it, knows it as this Cortex's own runner when it is, and tells it the new address", async () => {
    let own: string | null = null;
    const [old, fresh] = await Promise.all([cortex({ cortexOwnRunner: () => own }), cortex()]);
    await seed(old.now());
    // A machine joins, is wiped, joins again, and takes its old place by the board's own Replace (ADR 0031).
    const { ctx } = old.now().server;
    const { id, stop } = await joinedMachine(old.now());
    await stop();
    ctx.services.disconnects.disconnected(id);
    const machine = await joinedMachine(old.now());
    ctx.integrations.fleet.replace(id, machine, "user");
    await vi.waitFor(() => {
      const machines = ctx.integrations.fleet.list().machines;
      expect(machines.find((m) => m.id === id)?.connection).toBe("connected");
      expect(machines.some((m) => m.id === machine.id)).toBe(false);
    }, SERVER_WAIT);
    const [atOld, atNew] = await Promise.all([ownerBrowser(old.now()), ownerBrowser(fresh.now())]);
    const preview = () => atOld.json<ServerMovePreview>(`${LOCAL_SERVER_MOVES_PATH}/preview`);

    // As this Cortex's own runner it is no machine to move to, which leaves the one `seed` puts on the list.
    own = machine.instanceId;
    const onIt = await preview();
    expect(onIt.onThisComputer).toBe(true);
    expect(onIt.machines.map((m) => m.id)).toEqual(["m-engine"]);
    own = null;
    const beside = await preview();
    expect(beside).toMatchObject({ onThisComputer: false, counts: { machines: 2 } });
    expect(beside.machines.find((m) => m.id === id)).toMatchObject({ connected: true });

    await startMove(atOld, atNew, fresh.now().server.url);
    const verifying = await until(atOld, "verifying");
    await fresh.restarted();
    expect(verifying.runners).toEqual(expect.arrayContaining([expect.objectContaining({ id, state: "moved" })]));
    expect(machine.connects()).toMatchObject({ url: fresh.now().server.url, token: machine.token });
  }, 45_000);
});

describe("moving the whole server to a joined machine", () => {
  it("never writes the sign-in's secret or, once over, the move's key to the database", async () => {
    const old = await cortex();
    await seed(old.now());
    const atOld = await ownerBrowser(old.now());
    const clientSecret = "the-provider's-client-secret";
    // To "engine", which isn't connected: the move waits for it.
    const started = await atOld.json<StartedServerMove>(LOCAL_SERVER_MOVES_PATH, {
      method: "POST",
      json: {
        target: {
          kind: "machine",
          machineId: "m-engine",
          signIn: {
            kind: "oidc",
            publicUrl: "https://engine.example.com",
            ownerEmail: "owner@example.com",
            oidc: { issuer: "https://id.example.com", clientId: "board-client", clientSecret },
            workos: null,
          },
        },
      },
    });
    const row = () => old.now().host.store.serverMoves.get(started.move.id)!;
    await until(atOld, "waiting");
    expect(JSON.stringify(row().data)).not.toContain(clientSecret);
    expect(row().data).toMatchObject({ signIn: { kind: "oidc", oidc: null } });
    expect(row().data.key).toBeTruthy();

    await atOld.json<ServerMoveView>(`${LOCAL_SERVER_MOVES_PATH}/${started.move.id}/cancel`, { method: "POST" });
    await until(atOld, "cancelled");
    expect(row().data.key).toBeUndefined();
  }, 30_000);

  it("its runner starts the new Cortex, the copy goes over its connection, and it follows the server there", async () => {
    const old = await cortex();
    const { task } = await seed(old.now());
    const fleetTiming = { runnerHost: { outward: { fileCheckMs: 50, retryDelay: () => 100 } } };
    // The machine: a runner in its background service, whose Cortex has a data dir and a port of its own.
    const cortexHome = mkdtempSync(join(tmpdir(), `${BRAND.id}-cortex-`));
    const cortexPort = await freePort();
    let runnerHome = "";
    let serviceCortex: RunningServer | null = null;
    const cortexConfig = () =>
      serverConfig({
        role: "cortex",
        homeDir: cortexHome,
        port: cortexPort,
        // `local` until a move brings a sign-in of its own, as the service's Cortex has.
        signIn: loadSignIn(
          { [brandEnv("SIGN_IN")]: "local", ...signInFileEnv(runnerHome) },
          { bind: "loopback", proxy: null },
        ),
      });
    const service: ServiceParts = {
      runner: () => null,
      cortexConfig,
      // As the supervisor does: the service starts the Cortex on the copy.
      switchToCortex: () => {
        void (async () => {
          serviceCortex = await startServer(cortexConfig(), withoutProcesses());
        })();
      },
    };
    const runner = await startServer(
      serverConfig({ role: "runner" }),
      withoutProcesses({
        log: { warn: () => {}, info: () => {} },
        // On the owner's tailnet, as `tailscale status` says.
        tailnetName: () => Promise.resolve("engine.tail1.ts.net"),
        ...fleetTiming,
      }),
      service,
    );
    runnerHome = (runner.ctx.config as unknown as { homeDir: string }).homeDir;
    const { token } = old.now().server.ctx.services.devices.add({ kind: "runner", name: "engine" });
    createConnectionFile(runnerHome).write({
      url: old.now().server.url,
      token,
      board: { instanceId: old.now().server.ctx.instanceId, name: "Main" },
    });
    await vi.waitFor(() => expect(old.now().host.store.machines.all()).toHaveLength(2), { timeout: 10_000 });
    const machine = old
      .now()
      .host.store.machines.all()
      .find((m) => m.routes.length > 0)!;

    const atOld = await ownerBrowser(old.now());
    const preview = await atOld.json<ServerMovePreview>(`${LOCAL_SERVER_MOVES_PATH}/preview`);
    expect(preview.machines.find((m) => m.id === machine.id)).toMatchObject({
      connected: true,
      host: { service: true, dataDir: "empty", port: cortexPort, tailnetName: "engine.tail1.ts.net" },
      why: null,
    });
    const address = `http://127.0.0.1:${cortexPort}`;
    // `local` trusts whoever is at that computer, so a move never sets it up on another.
    const local = await atOld.request(LOCAL_SERVER_MOVES_PATH, {
      method: "POST",
      json: {
        target: {
          kind: "machine",
          machineId: machine.id,
          signIn: { kind: "local", publicUrl: address, ownerEmail: "", oidc: null, workos: null },
        },
      },
    });
    expect(local.status).toBe(400);
    expect(await local.text()).toContain("can't sign in with local");
    const started = await atOld.json<StartedServerMove>(LOCAL_SERVER_MOVES_PATH, {
      method: "POST",
      json: {
        target: {
          kind: "machine",
          machineId: machine.id,
          signIn: { kind: "passkey", publicUrl: address, ownerEmail: "", oidc: null, workos: null },
        },
      },
    });
    expect(started.allowUrl).toBeNull();
    const verifying = await until(atOld, "verifying");
    // A passkey is bound to the address, so the owner adds one there with this link.
    expect(verifying.setupLink).toMatch(new RegExp(`^${address}/auth/passkey/new#code=`));
    expect(verifying.runners).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: machine.name, state: "moved" })]),
    );

    // The runner connects to the server at its new address, with the same credential.
    expect(createConnectionFile(runnerHome).read()).toMatchObject({ url: address, token });
    const moved: RunningServer = serviceCortex!;
    const ctx = (moved.boards as BoardHost).moving.contextOf(moved.boards!.defaultId())!;
    expect(ctx.services.tasks.detail(task.id).title).toBe("Do it");
    await vi.waitFor(
      () => expect(moved.ctx.integrations.fleet.list().machines.some((m) => m.connection === "connected")).toBe(true),
      { timeout: 10_000 },
    );

    // The link lapses before the owner used it (30 minutes): the new host makes another, which the wizard shows (U-C1b).
    const movedStore = (moved.boards as BoardHost).store;
    const first = verifying.setupLink!.slice(verifying.setupLink!.indexOf("#code=") + "#code=".length);
    movedStore.write(() => movedStore.passkeys.replaceSetupCode(sha256(first), new Date(0).toISOString()));
    await vi.waitFor(
      async () => {
        const { move } = await atOld.json<CurrentServerMove>(`${LOCAL_SERVER_MOVES_PATH}/current`);
        expect(move?.setupLink).toMatch(new RegExp(`^${address}/auth/passkey/new#code=`));
        expect(move?.setupLink).not.toBe(verifying.setupLink);
      },
      { timeout: 15_000 },
    );
    // What the new host says now, as the old one's next look would hear it.
    const hostMoves = (moved.boards as BoardHost).serverMoves!;
    const current = async () => {
      const [record] = movedStore.serverMoves.all("to");
      return Promise.resolve(hostMoves.receiver.status(record!).setupLink);
    };
    const renewed = await current();
    const at = () => new Date().toISOString();

    // A recovery code made on this machine (`sign-in setup`) takes the link's place: the move's status doesn't undo it,
    // nor make another that would (R9), and the wizard stops offering a link that no longer works (R8).
    movedStore.write(() =>
      movedStore.passkeys.replaceSetupCode(sha256("recovery"), new Date(Date.now() + 60_000).toISOString()),
    );
    expect(await current()).toBeNull();
    expect(movedStore.passkeys.setupCodeLive(sha256("recovery"), at())).toBe(true);

    // The owner used the link and has a passkey here; signing out leaves no browser signed in, and the link is spent. The
    // move key's holder gets no new link to add a passkey with (R9).
    const code = renewed!.slice(renewed!.indexOf("#code=") + "#code=".length);
    movedStore.write(() => {
      movedStore.passkeys.replaceSetupCode(sha256(code), new Date(Date.now() + 60_000).toISOString());
      movedStore.passkeys.takeSetupCode(sha256(code), at());
      movedStore.passkeys.insert({
        id: "new-host",
        credentialId: "cred-new",
        publicKey: "key",
        counter: 0,
        transports: [],
        name: "Laptop",
        createdAt: at(),
        lastUsedAt: null,
      });
    });
    expect(await current()).toBeNull();
    expect(movedStore.passkeys.setupCodeWaiting(at())).toBe(false);

    await moved.close();
    await runner.close();
    rmSync(cortexHome, { recursive: true, force: true });
    rmSync(runnerHome, { recursive: true, force: true });
  }, 30_000);
});
