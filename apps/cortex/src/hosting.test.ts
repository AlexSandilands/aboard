import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { brandEnv } from "@repo/contracts";
import { loadBucket } from "@repo/server/bucket";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boardsToRestore, inMemory, replicateConfig, restoreConfig, serverEnv, type Env } from "./hosting.ts";

/** The server's list of boards in `dir`, with these rows: id, name, when it was made and archived, and whether it is the first. */
function writeList(dir: string, rows: readonly string[]): void {
  const db = new DatabaseSync(join(dir, "server.sqlite"));
  db.exec("CREATE TABLE boards (id TEXT, name TEXT, created_at TEXT, archived_at TEXT, is_first INTEGER)");
  if (rows.length > 0) db.exec(`INSERT INTO boards VALUES ${rows.join(", ")}`);
  db.close();
}

const branded = (values: Env): Env =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [brandEnv(key), value]));

describe("serverEnv", () => {
  it("keeps the data on the volume and listens beyond the container", () => {
    expect(serverEnv({})).toMatchObject(branded({ HOME: "/data", BIND: "public" }));
    expect(serverEnv({})[brandEnv("PROXY")]).toBeUndefined();
  });

  it("takes from Railway what Railway says", () => {
    const railway = {
      RAILWAY_PROJECT_ID: "p",
      RAILWAY_PUBLIC_DOMAIN: "board.up.railway.app",
      RAILWAY_VOLUME_MOUNT_PATH: "/app/data",
      PORT: "8080",
    };
    expect(serverEnv(railway)).toMatchObject(
      branded({
        HOME: "/app/data",
        PORT: "8080",
        PROXY: "railway",
        PUBLIC_URL: "https://board.up.railway.app",
      }),
    );
    // WorkOS's redirect URL comes from the address, so a domain of the user's in PUBLIC_URL needs nothing else.
    expect(serverEnv(railway)[brandEnv("WORKOS_REDIRECT_URL")]).toBeUndefined();
    const own = serverEnv({ ...railway, ...branded({ PUBLIC_URL: "https://board.example.com" }) });
    expect(own).toMatchObject(branded({ PUBLIC_URL: "https://board.example.com" }));
    expect(own[brandEnv("WORKOS_REDIRECT_URL")]).toBeUndefined();
  });
});

describe("Litestream's config", () => {
  const keys = { BUCKET: "boards", BUCKET_ACCESS_KEY_ID: "key", BUCKET_SECRET_ACCESS_KEY: "secret" };
  const bucket = (values: Env) => loadBucket(branded({ ...keys, ...values }))!;
  type Entry = { path?: string; dir?: string; replica: Record<string, unknown> };
  const entries = (text: string) => (JSON.parse(text) as { dbs: Entry[] }).dbs;
  const places = (text: string) => entries(text).map((entry) => [entry.path ?? entry.dir, entry.replica.path]);
  const replica = (values: Env) => entries(replicateConfig(bucket(values), "/data", false))[0]!.replica;

  it("copies the list, the first board and every other one, also those made later", () => {
    const text = replicateConfig(bucket({ BUCKET_PATH: "mine" }), "/data", false);
    expect(places(text)).toEqual([
      [join("/data", "server.sqlite"), "mine-server"],
      [join("/data", "data.sqlite"), "mine"],
      [join("/data", "boards"), "mine-boards"],
    ]);
    expect(entries(text)[2]).toMatchObject({ pattern: "data.sqlite", recursive: true, watch: true });
  });

  describe("for a data dir", () => {
    let root: string;
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "cortex-replicate-"));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("leaves the first board out only when the server surely has none", () => {
      const first = "('aaaaaaaa', 'Main', '2026-01-03', NULL, 1)";
      const archivedFirst = "('aaaaaaaa', 'Main', '2026-01-03', '2026-03-01', 1)";
      const other = "('bbbbbbbb', 'Work', '2026-01-02', NULL, 0)";
      const file = (name: string, text: string) => (dir: string) => writeFileSync(join(dir, name), text);
      const list = (rows: string[]) => (dir: string) => writeList(dir, rows);
      const cases: Array<{ what: string; make: Array<(dir: string) => void>; onTrial?: boolean; copied: boolean }> = [
        { what: "no list", make: [], copied: true },
        { what: "an empty list", make: [list([])], copied: true },
        { what: "the first board", make: [list([first, other])], copied: true },
        { what: "an archived first board", make: [list([archivedFirst, other])], copied: true },
        { what: "no first board", make: [list([other])], copied: false },
        {
          what: "no first board, but a file the server will take in",
          make: [list([other]), file("data.sqlite", "")],
          copied: true,
        },
        { what: "an unreadable list", make: [file("server.sqlite", "not a database at all")], copied: true },
        { what: "no first board, on trial", make: [list([other])], onTrial: true, copied: true },
      ];
      for (const { what, make, onTrial = false, copied } of cases) {
        const dir = mkdtempSync(join(root, "case-"));
        for (const step of make) step(dir);
        const paths = places(replicateConfig(bucket({}), dir, onTrial)).map(([at]) => at);
        const all = [join(dir, "server.sqlite"), join(dir, "data.sqlite"), join(dir, "boards")];
        expect(paths, `with ${what}`).toEqual(copied ? all : [all[0], all[2]]);
      }
    });
  });

  it("brings each board back from where the watched folder's copy of it goes", () => {
    const boards = [
      { id: "aaaaaaaa", first: true },
      { id: "bbbbbbbb", first: false },
    ];
    expect(places(restoreConfig(bucket({}), "/data", boards))).toEqual([
      [join("/data", "server.sqlite"), "cortex-server"],
      [join("/data", "data.sqlite"), "cortex"],
      [join("/data", "boards", "bbbbbbbb", "data.sqlite"), "cortex-boards/bbbbbbbb/data.sqlite"],
    ]);
  });

  it("is told about Railway's buckets", () => {
    const railway = replica({ BUCKET_ENDPOINT: "https://t3.storageapi.dev" });
    expect(railway).toMatchObject({ "force-path-style": false, "require-content-md5": false });
    expect(replica({ BUCKET_ENDPOINT: "http://minio:9000" })).not.toHaveProperty("require-content-md5");
  });

  it("hides a $ from Litestream, which would read a variable's name after it", () => {
    const text = replicateConfig(bucket({ BUCKET_SECRET_ACCESS_KEY: "se$cret" }), "/data", false);
    expect(text).not.toContain("$");
    expect(text).toContain(String.raw`se\x24cret`);
  });
});

describe("inMemory", () => {
  it("tells a mount that is gone with the container from a volume on a disk", () => {
    // tmpfs, and ramfs, whose number has the sign bit of 32 set.
    expect([0x01021994, 0x858458f6, 0x858458f6 | 0].map(inMemory)).toEqual([true, true, true]);
    // ext4, xfs, btrfs, overlayfs, NFS.
    expect([0xef53, 0x58465342, 0x9123683e, 0x794c7630, 0x6969].some(inMemory)).toBe(false);
  });
});

describe("boardsToRestore", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "cortex-restore-"));
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it("is every board on the list, archived ones too, and the one of a bucket from before there was a list", () => {
    const main = "('aaaaaaaa', 'Main', '2026-01-03', NULL, 1)";
    const old = "('bbbbbbbb', 'Old work', '2026-01-02', '2026-03-01', 0)";
    const later = { id: "bbbbbbbb", first: false, name: "Old work", archived: true, held: false };
    const rows = [
      { what: "no list", boards: null, back: [{ id: "", first: true, name: null }] },
      {
        what: "a list",
        boards: [old, main],
        back: [{ id: "aaaaaaaa", first: true, name: "Main", archived: false, held: false }, later],
      },
      { what: "a deleted first board", boards: [old], back: [later] },
    ];
    for (const { what, boards, back } of rows) {
      const dir = mkdtempSync(join(dataDir, "row-"));
      if (boards) writeList(dir, boards);
      expect(boardsToRestore(dir), `with ${what}`).toEqual(back);
    }
  });

  it("throws for a list that can't be read, so nothing starts over it", () => {
    writeFileSync(join(dataDir, "server.sqlite"), "not a database at all");
    expect(() => boardsToRestore(dataDir)).toThrow("file is not a database");
  });
});
