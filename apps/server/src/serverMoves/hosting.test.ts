import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND, SERVER_MOVE_KEEP_MS } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import { serverConfig } from "../test/serverConfig.ts";
import { createServerMoveHosting } from "./hosting.ts";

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

/** A Cortex data dir the server moved away from at `at`, as its own database records it. */
function movedAwayAt(homeDir: string, at: number): void {
  const db = new DatabaseSync(join(homeDir, SERVER_DB_FILE));
  db.exec("CREATE TABLE server_moves (id TEXT PRIMARY KEY, side TEXT, state TEXT, data_json TEXT)");
  db.prepare("INSERT INTO server_moves VALUES (?, 'from', 'done', ?)").run(
    "abcdefgh12345678",
    JSON.stringify({ stage: "done", keptUntil: new Date(at + SERVER_MOVE_KEEP_MS).toISOString() }),
  );
  db.close();
  writeFileSync(join(homeDir, "instance-id"), "x");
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
