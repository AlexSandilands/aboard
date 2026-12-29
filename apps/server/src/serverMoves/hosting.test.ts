import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND, SERVER_MOVE_KEEP_MS, type ServerMoveHostRequest, type ServerMoveSignIn } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import type { RunningServer } from "../server.ts";
import { serverConfig } from "../test/serverConfig.ts";
import { readPrivateJson } from "../privateFile.ts";
import { createServerMoveHosting } from "./hosting.ts";
import type { ServerMoveHooks } from "./index.ts";
import { cantHost } from "./sender.ts";
import { serverMoveDir } from "./snapshot.ts";
import { requestSwitch, stagedDir } from "./staged.ts";
import { signInFilePath, writeSignInFile, type StoredSignIn } from "./signInFile.ts";

// A joined machine's side of a server move, apart from a move: what it says of itself, and the copy a server left on it.

const dirs: string[] = [];
const temp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-${name}-`));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const quiet = { info: () => {}, warn: () => {} };

/**
 * A board of the copy: `moved` names where its mark says it went; `byMove` false for one that was archived before the
 * move, which the move didn't archive.
 */
type BoardRow = { archived: boolean; moved: boolean | string; byMove?: boolean };

const NEW_HOST = "https://new.example";

/** A Cortex data dir the server moved away from at `at`, as its own database records it, with its boards. */
function movedAwayAt(
  homeDir: string,
  at: number,
  remoteId?: string,
  boards: BoardRow[] = [{ archived: true, moved: true }],
): void {
  const db = new DatabaseSync(join(homeDir, SERVER_DB_FILE));
  db.exec("CREATE TABLE server_moves (id TEXT PRIMARY KEY, side TEXT, state TEXT, data_json TEXT, created_at TEXT)");
  db.exec("CREATE TABLE boards (id TEXT PRIMARY KEY, archived_at TEXT, moved_json TEXT)");
  for (const [i, board] of boards.entries()) {
    const to = board.moved === true ? NEW_HOST : board.moved;
    db.prepare("INSERT INTO boards VALUES (?, ?, ?)").run(
      `board${i}`,
      board.archived ? new Date(at).toISOString() : null,
      to ? JSON.stringify({ state: "moved", to, at: new Date(at).toISOString() }) : null,
    );
  }
  db.close();
  movedAgainAt(
    homeDir,
    at,
    "abcdefgh12345678",
    NEW_HOST,
    boards.flatMap((board, i) => (board.byMove === false ? [] : [`board${i}`])),
    remoteId,
  );
  writeFileSync(join(homeDir, "instance-id"), "x");
}

/** Another move away from the same copy, at `at`, of the boards `archived`. */
function movedAgainAt(
  homeDir: string,
  at: number,
  id: string,
  address: string,
  archived: string[],
  remoteId?: string,
): void {
  const db = new DatabaseSync(join(homeDir, SERVER_DB_FILE));
  db.prepare("INSERT INTO server_moves VALUES (?, 'from', 'done', ?, ?)").run(
    id,
    JSON.stringify({
      stage: "done",
      keptUntil: new Date(at + SERVER_MOVE_KEEP_MS).toISOString(),
      remoteId,
      address,
      archived,
    }),
    new Date(at).toISOString(),
  );
  db.close();
}

function hosting(homeDir: string | null, now: () => number, tailnetName: string | null = null) {
  return createServerMoveHosting({
    runnerHome: temp("runner"),
    cortexConfig: () => (homeDir ? serverConfig({ role: "cortex", homeDir, port: 4400 }) : null),
    start: () => Promise.reject(new Error("no Cortex starts in these tests")),
    switchToCortex: () => {},
    tailnetName: () => Promise.resolve(tailnetName),
    log: quiet,
    now: () => new Date(now()),
  });
}

describe("a machine that could host the server", () => {
  it("says its tailnet name, so the wizard picks Tailscale", async () => {
    const info = await hosting(temp("cortex"), Date.now, "engine.tail1.ts.net").info();
    expect(info).toMatchObject({ service: true, tailnetName: "engine.tail1.ts.net", port: 4400, dataDir: "empty" });
    expect(info.why).toBeNull();
  });

  it("can't, outside the background service", async () => {
    const info = await hosting(null, Date.now).info();
    expect(info.service).toBe(false);
    expect(info.why).toContain("background service");
  });
});

describe("the copy a server left when it moved away", () => {
  it("is kept for its week, then deleted when asked", async () => {
    const home = temp("cortex");
    const at = Date.now();
    let clock = at;
    movedAwayAt(home, at);
    const machine = hosting(home, () => clock);
    expect((await machine.info()).dataDir).toBe("moved-away");

    // Only that server's Move back goes onto it: a move of another one finds it isn't empty.
    expect(cantHost(await machine.info(), false)).toContain("copy of a server that moved away");
    expect(cantHost(await machine.info(), true)).toBeNull();

    clock = at + SERVER_MOVE_KEEP_MS - 60_000;
    await expect(machine.deleteOld("abcdefgh12345678")).rejects.toThrow("week isn't over");
    expect(existsSync(join(home, SERVER_DB_FILE))).toBe(true);

    clock = at + SERVER_MOVE_KEEP_MS + 60_000;
    await expect(machine.deleteOld("someothermove123")).rejects.toThrow("No copy of that move");
    await machine.deleteOld("abcdefgh12345678");
    expect(existsSync(join(home, SERVER_DB_FILE))).toBe(false);
    expect(existsSync(join(home, "instance-id"))).toBe(false);
    expect((await machine.info()).dataDir).toBe("empty");
  });
});

describe("a copy that was turned on again after the move", () => {
  // Restoring a board takes its moved mark off: what was done in it since is only here.
  it.each([
    ["a board runs again", { archived: false, moved: false }],
    ["a board was restored, then archived again", { archived: true, moved: false }],
  ])("isn't deleted when %s", async (_, restored) => {
    const home = temp("cortex");
    const at = Date.now();
    movedAwayAt(home, at, "newhostmoveid123", [{ archived: true, moved: true }, restored]);
    const machine = hosting(home, () => at + SERVER_MOVE_KEEP_MS + 60_000);
    for (const id of ["abcdefgh12345678", "newhostmoveid123"]) {
      await expect(machine.deleteOld(id)).rejects.toThrow("turned on again");
    }
    expect(existsSync(join(home, SERVER_DB_FILE))).toBe(true);
  });

  it("is deleted when a board was archived before the move, which the move left as it was", async () => {
    const home = temp("cortex");
    const at = Date.now();
    movedAwayAt(home, at, "newhostmoveid123", [
      { archived: true, moved: true },
      { archived: true, moved: false, byMove: false },
    ]);
    await hosting(home, () => at + SERVER_MOVE_KEEP_MS + 60_000).deleteOld("newhostmoveid123");
    expect(existsSync(join(home, SERVER_DB_FILE))).toBe(false);
  });

  it("isn't deleted by an older move once it moved again: that move's copy is the one here", async () => {
    const home = temp("cortex");
    const at = Date.now();
    // Restored after the first move, worked in, then moved again elsewhere: the marks name the second move.
    movedAwayAt(home, at, "newhostmoveid123", [{ archived: true, moved: "https://other.example" }]);
    const later = at + 60_000;
    movedAgainAt(home, later, "secondmove123456", "https://other.example", ["board0"]);
    const machine = hosting(home, () => later + 2 * SERVER_MOVE_KEEP_MS);
    for (const id of ["abcdefgh12345678", "newhostmoveid123"]) {
      await expect(machine.deleteOld(id)).rejects.toThrow("moved again");
    }
    expect(existsSync(join(home, SERVER_DB_FILE))).toBe(true);
    // Even one to the same address: the later move is the one to delete it by.
    const same = temp("cortex");
    movedAwayAt(same, at, "newhostmoveid123");
    movedAgainAt(same, later, "secondmove123456", NEW_HOST, ["board0"]);
    await expect(hosting(same, () => later + 2 * SERVER_MOVE_KEEP_MS).deleteOld("newhostmoveid123")).rejects.toThrow(
      "moved again",
    );
    await hosting(same, () => later + 2 * SERVER_MOVE_KEEP_MS).deleteOld("secondmove123456");
    expect(existsSync(join(same, SERVER_DB_FILE))).toBe(false);
  });
});

describe("the copy a server left when it moved to an address", () => {
  // The new Cortex made its own id for the move when the owner allowed it there, which the old one kept as `remoteId`:
  // that is the id the new Cortex asks to delete by.
  it("is deleted by the new Cortex's id for the move", async () => {
    const home = temp("cortex");
    const at = Date.now();
    movedAwayAt(home, at, "newhostmoveid123");
    const machine = hosting(home, () => at + SERVER_MOVE_KEEP_MS + 60_000);
    await machine.deleteOld("newhostmoveid123");
    expect(existsSync(join(home, SERVER_DB_FILE))).toBe(false);
  });
});

describe("the relay to the Cortex here", () => {
  it("passes the move API only, never the rest of that Cortex", async () => {
    const reached: string[] = [];
    const machine = createServerMoveHosting({
      runnerHome: temp("runner"),
      cortexConfig: () => serverConfig({ role: "cortex", homeDir: temp("cortex"), port: 4400 }),
      start: () => Promise.reject(new Error("no Cortex starts in these tests")),
      switchToCortex: () => {},
      cortexHere: () => (request) => {
        reached.push(new URL(request.url).pathname);
        return Response.json({ ok: true });
      },
      log: quiet,
      now: () => new Date(),
    });
    const relay = (path: string, method = "GET") =>
      machine.relay(new Request(`http://runner.test/fleet/server-move/relay${path}`, { method }), path);

    const refused = ["/api/tasks", "/mcp", "/server-moves/back", "/server-moves/short/build", "/api/server-moves"];
    const statuses = await Promise.all(refused.map(async (path) => [path, (await relay(path, "POST")).status]));
    expect(statuses).toEqual(refused.map((path) => [path, 404]));
    expect(reached).toEqual([]);

    expect((await relay("/server-moves/hello")).status).toBe(200);
    expect((await relay("/server-moves/abcdefgh12345678/build", "POST")).status).toBe(200);
    expect(reached).toEqual(["/server-moves/hello", "/server-moves/abcdefgh12345678/build"]);
  });
});

describe("the sign-in of the Cortex a move starts here", () => {
  const tailnet: StoredSignIn = {
    kind: "tailscale",
    publicUrl: "https://engine.tail1.ts.net",
    ownerEmail: "",
    oidc: null,
    workos: null,
    cookieSecret: "kept-secret",
  };

  function machine() {
    const runnerHome = temp("runner");
    let seen: StoredSignIn | null = null;
    const here = createServerMoveHosting({
      runnerHome,
      cortexConfig: () => serverConfig({ role: "cortex", homeDir: temp("cortex"), port: 4400 }),
      start: () => {
        seen = readPrivateJson(signInFilePath(runnerHome)) as StoredSignIn | null;
        return Promise.reject(new Error("it doesn't start"));
      },
      switchToCortex: () => {},
      log: quiet,
      now: () => new Date(),
    });
    return { runnerHome, here, seen: () => seen };
  }
  const request = (over: { backFrom: string | null; kind: "local" | "passkey" }) => ({
    moveId: "abcdefgh12345678",
    keyHash: "hash",
    from: "https://nuc.tail1.ts.net",
    backFrom: over.backFrom,
    signIn: { kind: over.kind, publicUrl: "https://engine.tail1.ts.net", ownerEmail: "", oidc: null, workos: null },
  });

  it("is the one it had here before on Move back, not the request's local", async () => {
    const { runnerHome, here, seen } = machine();
    writeSignInFile(runnerHome, tailnet);
    await expect(here.start(request({ backFrom: "ponmlkjihgfedcba", kind: "local" }))).rejects.toThrow(
      "it doesn't start",
    );
    expect(seen()).toEqual(tailnet);
    expect(readPrivateJson(signInFilePath(runnerHome))).toEqual(tailnet);
  });

  it("goes back to what it was when the start fails", async () => {
    const { runnerHome, here, seen } = machine();
    writeSignInFile(runnerHome, tailnet);
    await expect(here.start(request({ backFrom: null, kind: "passkey" }))).rejects.toThrow("it doesn't start");
    expect(seen()).toMatchObject({ kind: "passkey", cookieSecret: "kept-secret" });
    expect(readPrivateJson(signInFilePath(runnerHome))).toEqual(tailnet);
  });
});

describe("a Move back that ends before the switch", () => {
  it("leaves the machine's own sign-in as it was", async () => {
    const runnerHome = temp("runner");
    const tailnet: StoredSignIn = {
      kind: "tailscale",
      publicUrl: "https://engine.tail1.ts.net",
      ownerEmail: "",
      oidc: null,
      workos: null,
      cookieSecret: "kept-secret",
    };
    writeSignInFile(runnerHome, tailnet);
    const started = {
      url: "http://127.0.0.1:4400",
      fetch: () => Response.json({}),
      close: () => Promise.resolve(),
      onServerMove: () => {},
      boards: { serverMoves: { receiver: { acceptKey: () => {} } } },
    } as unknown as RunningServer;
    const here = createServerMoveHosting({
      runnerHome,
      cortexConfig: () => serverConfig({ role: "cortex", homeDir: temp("cortex"), port: 4400 }),
      start: () => Promise.resolve(started),
      switchToCortex: () => {},
      log: quiet,
      now: () => new Date(),
    });
    await here.start({
      moveId: "abcdefgh12345678",
      keyHash: "hash",
      from: "https://nuc.tail1.ts.net",
      backFrom: "ponmlkjihgfedcba",
      signIn: { kind: "local", publicUrl: "https://engine.tail1.ts.net", ownerEmail: "", oidc: null, workos: null },
    });
    await here.stop();
    // A second try starts that Cortex as it signed in, with the secret its secrets are sealed under.
    expect(readPrivateJson(signInFilePath(runnerHome))).toEqual(tailnet);
  });
});

/** A machine whose Cortexes are stand-ins: `running` has the ones not stopped, each with the hooks the runner set. */
function standIns(runnerHome = temp("runner"), homeDir = temp("cortex"), now = () => new Date()) {
  const running: Array<{ moveId: string; hooks: Partial<ServerMoveHooks> }> = [];
  const here = createServerMoveHosting({
    runnerHome,
    cortexConfig: () => serverConfig({ role: "cortex", homeDir, port: 4400 }),
    start: () => {
      // One data dir and one port: a second Cortex there would fail.
      if (running.length > 0) return Promise.reject(new Error("the port is taken"));
      const cortex: (typeof running)[number] = { moveId: "", hooks: {} };
      running.push(cortex);
      return Promise.resolve({
        url: "http://127.0.0.1:4400",
        fetch: () => Response.json({}),
        close: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          running.splice(running.indexOf(cortex), 1);
        },
        onServerMove: (hooks: Partial<ServerMoveHooks>) => void Object.assign(cortex.hooks, hooks),
        boards: {
          serverMoves: { receiver: { acceptKey: ({ moveId }: { moveId: string }) => void (cortex.moveId = moveId) } },
        },
      } as unknown as RunningServer);
    },
    switchToCortex: () => {},
    log: quiet,
    now,
  });
  return { here, runnerHome, running, moves: () => running.map((c) => c.moveId) };
}

const hostRequest = (over: Partial<ServerMoveHostRequest> = {}): ServerMoveHostRequest => ({
  moveId: "abcdefgh12345678",
  keyHash: "hash",
  from: "https://nuc.tail1.ts.net",
  backFrom: null,
  signIn: { kind: "passkey", publicUrl: "https://new.example", ownerEmail: "", oidc: null, workos: null },
  ...over,
});

describe("a move that ended while its machine couldn't be told", () => {
  const next = hostRequest({ moveId: "secondmove123456" });

  it("lets go of the Cortex started for it once that Cortex gives the move up", async () => {
    const { here, runnerHome, running, moves } = standIns();
    await here.start(hostRequest());
    const ended = running[0]!.hooks.ended!;
    // An earlier move in the same data isn't the one it runs for. A start waits for whatever that began.
    ended("anothermove12345");
    await here.start(hostRequest());
    expect(moves()).toEqual(["abcdefgh12345678"]);

    ended("abcdefgh12345678");
    // Any server's: nothing is moving here now.
    const other = { ...next, from: "https://another.example" };
    await here.start(other);
    expect(moves()).toEqual(["secondmove123456"]);
    // Said again, late: the Cortex of the next move stays.
    ended("abcdefgh12345678");
    await here.start(other);
    expect(moves()).toEqual(["secondmove123456"]);

    running[0]!.hooks.ended!("secondmove123456");
    await vi.waitFor(() => expect(moves()).toEqual([]));
    await here.close();
    expect(existsSync(signInFilePath(runnerHome))).toBe(false);
  });

  it("makes way for the same server's next move, and not for another server's", async () => {
    const { here, moves } = standIns();
    await here.start(hostRequest());
    await expect(here.start(hostRequest({ ...next, from: "https://another.example" }))).rejects.toThrow(
      "Another server is moving here",
    );
    expect(moves()).toEqual(["abcdefgh12345678"]);
    await here.start(next);
    expect(moves()).toEqual(["secondmove123456"]);
  });
});

describe("a provider's secrets, which the old Cortex sends once", () => {
  const publicUrl = "https://new.example";
  const none = { publicUrl, ownerEmail: "owner@example.com", oidc: null, workos: null };
  const oidc = { issuer: "https://id.example", clientId: "client", clientSecret: "oidc-secret" };
  const workos = { apiKey: "workos-key", clientId: "client" };
  const storedIn = (runnerHome: string) => readPrivateJson(signInFilePath(runnerHome)) as StoredSignIn;

  /** The move's sign-in as a machine keeps it, after its runner started again and was asked again with `signIn`. */
  async function askedAgain(first: ServerMoveSignIn, signIn: ServerMoveSignIn) {
    const before = standIns();
    await before.here.start(hostRequest({ signIn: first }));
    const kept = storedIn(before.runnerHome);
    // As the runner stops: the file stays, unlike when the move ends.
    await before.here.close();
    const after = standIns(before.runnerHome);
    await after.here.start(hostRequest({ signIn }));
    return { kept, now: storedIn(before.runnerHome) };
  }

  it.each<[string, ServerMoveSignIn]>([
    ["OpenID Connect", { ...none, kind: "oidc", oidc }],
    ["WorkOS", { ...none, kind: "workos", workos }],
  ])("are kept for %s when the runner starts again before the switch", async (_, signIn) => {
    const { kept, now } = await askedAgain(signIn, { ...signIn, oidc: null, workos: null });
    expect(kept).toMatchObject(signIn);
    expect(now).toEqual(kept);
  });

  it.each<[string, ServerMoveSignIn]>([
    ["another provider", { ...none, kind: "workos" }],
    ["another address", { ...none, kind: "oidc", publicUrl: "https://other.example" }],
  ])("aren't taken for %s", async (_, signIn) => {
    const { now } = await askedAgain({ ...none, kind: "oidc", oidc }, signIn);
    expect(now).toMatchObject({ kind: signIn.kind, publicUrl: signIn.publicUrl, oidc: null, workos: null });
  });
});

describe("a move whose runner stopped", () => {
  const MOVE = "abcdefgh12345678";
  const tailnet: StoredSignIn = {
    kind: "tailscale",
    publicUrl: "https://engine.tail1.ts.net",
    ownerEmail: "",
    oidc: null,
    workos: null,
    cookieSecret: "kept-secret",
  };

  /** A runner that stopped while it hosted a move, with what the Cortex it started had by then. */
  async function stopped(
    row: { state: string; copyUntil?: number } | null,
    request = hostRequest(),
    had: StoredSignIn | null = null,
  ) {
    const [runnerHome, homeDir] = [temp("runner"), temp("cortex")];
    if (had) writeSignInFile(runnerHome, had);
    const before = standIns(runnerHome, homeDir);
    await before.here.start(request);
    const images = join(serverMoveDir(homeDir, request.moveId), "incoming");
    mkdirSync(images, { recursive: true });
    const db = new DatabaseSync(join(homeDir, SERVER_DB_FILE));
    db.exec("CREATE TABLE server_moves (id TEXT PRIMARY KEY, side TEXT, state TEXT, data_json TEXT)");
    if (row) {
      const data = { copyUntil: new Date(row.copyUntil ?? Date.now() + 60_000).toISOString() };
      db.prepare("INSERT INTO server_moves VALUES (?, 'to', ?, ?)").run(MOVE, row.state, JSON.stringify(data));
    }
    db.close();
    await before.here.close();
    return {
      homeDir,
      again: (now?: () => Date) => standIns(runnerHome, homeDir, now),
      kept: () => ({ images: existsSync(images), signIn: existsSync(signInFilePath(runnerHome)) }),
      signIn: () => readPrivateJson(signInFilePath(runnerHome)),
    };
  }

  it.each([["allowed"], ["built"]])("keeps what came of one %s until its time is over", async (state) => {
    const until = Date.now() + 60_000;
    const machine = await stopped({ state, copyUntil: until });
    await machine.again(() => new Date(until - 1)).here.sweep();
    expect(machine.kept()).toEqual({ images: true, signIn: true });
    await machine.again(() => new Date(until)).here.sweep();
    expect(machine.kept()).toEqual({ images: false, signIn: false });
  });

  it.each([
    ["was cancelled there", { state: "cancelled" }],
    ["never reached the new Cortex", null],
  ])("clears up at once after one that %s", async (_, row) => {
    const machine = await stopped(row);
    await machine.again().here.sweep();
    expect(machine.kept()).toEqual({ images: false, signIn: false });
  });

  it.each<[string, StoredSignIn | null]>([
    ["the sign-in from before", tailnet],
    ["none where there was none before", null],
  ])("puts back %s a Move back, though it was started there twice", async (_, had) => {
    const request = hostRequest({ backFrom: "ponmlkjihgfedcba" });
    const machine = await stopped({ state: "allowed" }, request, had);
    const second = machine.again();
    await second.here.start(request);
    await second.here.stop();
    expect(machine.kept().images).toBe(false);
    expect(machine.signIn()).toEqual(had);
  });

  it.each([["switching"], ["arrived"], ["on"]])("touches nothing of one that is %s", async (state) => {
    const machine = await stopped({ state, copyUntil: 0 });
    await machine.again().here.sweep();
    expect(machine.kept()).toEqual({ images: true, signIn: true });
  });

  it("touches nothing once the switch was asked for, though the move doesn't say so yet", async () => {
    const machine = await stopped({ state: "built", copyUntil: 0 });
    mkdirSync(stagedDir(machine.homeDir, MOVE), { recursive: true });
    requestSwitch(machine.homeDir, MOVE);
    await machine.again().here.sweep();
    expect(machine.kept()).toEqual({ images: true, signIn: true });
  });

  it("makes way for the next move, which gets nothing of its sign-in", async () => {
    const oidc = { issuer: "https://id.example", clientId: "client", clientSecret: "oidc-secret" };
    const signIn: ServerMoveSignIn = { ...hostRequest().signIn, kind: "oidc", oidc };
    const machine = await stopped({ state: "allowed" }, hostRequest({ signIn }));
    const next = machine.again();
    await next.here.start(hostRequest({ moveId: "secondmove123456", signIn: { ...signIn, oidc: null } }));
    expect(next.moves()).toEqual(["secondmove123456"]);
    expect(machine.kept().images).toBe(false);
    expect(machine.signIn()).toMatchObject({ kind: "oidc", oidc: null });
  });
});
