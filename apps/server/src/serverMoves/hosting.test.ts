import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND, SERVER_MOVE_KEEP_MS } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import type { RunningServer } from "../server.ts";
import { serverConfig } from "../test/serverConfig.ts";
import { readPrivateJson } from "../privateFile.ts";
import { createServerMoveHosting } from "./hosting.ts";
import { cantHost } from "./sender.ts";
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
