import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { canonicalPath, folderKey } from "../../sail/worktrees.ts";
import { silentFolders } from "../../test/silentFolders.ts";
import { createFolderLooks, ownFolder, realPathOf } from "./folderLooks.ts";
import { createFolderGate, createTurns, NO_ANSWER } from "./folderReads.ts";

const home = realpathSync.native(mkdtempSync(join(tmpdir(), `${BRAND.id}-looks-`)));
const at = (...parts: string[]) => join(home, ...parts);
mkdirSync(at("notes", "child"), { recursive: true });
mkdirSync(at("nas"));
mkdirSync(at("app"));
writeFileSync(at("file.txt"), "");
symlinkSync(at("notes", "child"), at("alias"), "junction");
symlinkSync(at("nowhere"), at("dangling"), "junction");
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("where a folder really is", () => {
  it("is what the synchronous look says, however the folder is spelled", async () => {
    const spelled = [
      at("notes"),
      `${at("notes")}/`,
      at("alias"),
      `${at("alias")}/..`,
      at("alias", "new", "deeper"),
      at("nowhere", "deeper"),
      at("dangling", "deeper"),
      at("file.txt"),
      "package.json",
      ".",
      ...(process.platform === "win32" ? [at("NOTES"), at("notes").replaceAll("\\", "/")] : []),
    ];
    const looks = createFolderLooks({ turn: createTurns() });
    const seen = await looks.look(spelled);
    for (const path of spelled) {
      expect(await realPathOf(path)).toBe(canonicalPath(path));
      expect(seen.get(path)?.key).toBe(folderKey(path));
    }
  });
});

describe("looking folders up", () => {
  it("says what is there, a file and what isn't", async () => {
    const seen = await createFolderLooks({ turn: createTurns() }).look([at("notes"), at("file.txt"), at("gone")]);
    expect([...seen.values()].map((one) => one.state)).toEqual(["folder", "file", "missing"]);
  });

  it("gives up on one that never answers in time, and keeps what was last seen", async () => {
    const drive = silentFolders();
    const looks = createFolderLooks({ files: drive.files, turn: createTurns() });
    await looks.look([at("nas"), at("app")]);
    drive.silence(at("nas"));

    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const seen = await looks.look([at("app"), at("nas"), at("notes")], 60);
    clearInterval(timer);
    expect([...seen.keys()]).toEqual([at("app")]);
    expect(ticks).toBeGreaterThan(2);
    expect(looks.last(at("nas"))?.state).toBe("folder");
    expect(looks.last(at("notes"))).toBeNull();
    expect(looks.place(`${at("notes")}/`).key).toBe(folderKey(at("notes")));
    expect([looks.silent(at("nas")), looks.silent(at("notes"))]).toEqual([true, false]);
  });

  it("waits for a silent one once, and looks at it last when it has come back", async () => {
    const drive = silentFolders(at("nas"));
    const looks = createFolderLooks({ files: drive.files, turn: createTurns() });
    await looks.look([at("nas"), at("app")], 40);
    // Still out: the others would only wait for it again, so nothing is asked.
    const asked = drive.asked.length;
    const before = Date.now();
    expect((await looks.look([at("nas"), at("app")], 5_000)).size).toBe(0);
    expect(Date.now() - before).toBeLessThan(2_000);
    expect(drive.asked).toHaveLength(asked);

    await drive.release();
    expect(looks.silentLast([at("nas"), at("app"), at("app")])).toEqual([at("app"), at("nas")]);
    expect([...(await looks.look([at("nas"), at("app")])).keys()]).toEqual([at("app"), at("nas")]);
    expect(looks.silent(at("nas"))).toBe(false);
  });

  it("asks no more of a drive once its time is over, so it doesn't keep the turn", async () => {
    const calls: string[] = [];
    const files = {
      realpath: (path: string) => (calls.push("realpath"), realpath(path)),
      stat: async (path: string) => {
        calls.push("stat");
        await new Promise((done) => setTimeout(done, 60));
        return stat(path);
      },
    };
    const looks = createFolderLooks({ files, turn: createTurns() });
    expect((await looks.look([at("nas")], 20)).size).toBe(0);
    await new Promise((done) => setTimeout(done, 100));
    expect(calls).toEqual(["stat"]);
  });

  it("looks at a folder that is being opened whatever another is waiting for", async () => {
    const drive = silentFolders(at("nas"));
    const looks = createFolderLooks({ files: drive.files, turn: createTurns() });
    await looks.look([at("nas")], 20);
    expect((await looks.lookOpened(at("app"))).state).toBe("folder");
  });

  it("keeps the place of a folder that opened and then went silent, however often it is asked for", async () => {
    const drive = silentFolders(at("nas"));
    const looks = createFolderLooks({ files: drive.files, turn: createTurns() });
    const gate = createFolderGate({
      ms: 30,
      open: () => Promise.resolve(),
      drive: (folder) => Promise.resolve(folder),
    });
    const look = (folder: string) => gate(folder, () => looks.lookOpened(folder));
    for (let i = 0; i < 4; i++) expect(await look(at("nas"))).toBe(at("nas"));
    // One read is out, not four.
    expect(drive.asked).toEqual([at("nas")]);
    expect(await look(at("app"))).toBeNull();
    await drive.release();
    expect(await look(at("nas"))).toBeNull();
    expect(looks.last(at("nas"))?.state).toBe("folder");
  });

  it("doesn't wait again and again for a read of somebody else's that has the turn", async () => {
    const turn = createTurns();
    expect(await turn(() => new Promise<never>(() => {}), Date.now() + 20)).toBe(NO_ANSWER);
    const looks = createFolderLooks({ turn });
    const asked = Date.now();
    expect((await looks.look([at("app")])).size).toBe(0);
    expect(Date.now() - asked).toBeLessThan(1_000);
    // That folder was never tried, so nothing is said of it.
    expect(looks.silent(at("app"))).toBe(false);
  });

  it("gives other reads in a folder the same turn", async () => {
    const looks = createFolderLooks({ turn: createTurns() });
    expect(await looks.read(at("nas"), () => new Promise<never>(() => {}), Date.now() + 20)).toBe(NO_ANSWER);
    expect(looks.silent(at("nas"))).toBe(true);
    expect(await looks.read(at("app"), async () => 1, Date.now() + 5_000)).toBe(NO_ANSWER);
  });
});

describe("what is in one of the runner's own folders", () => {
  mkdirSync(at("own", "1-edit", "src"), { recursive: true });
  // A checkout there may hold a link to anywhere.
  symlinkSync(at("app"), at("own", "1-edit", "out"), "junction");

  it("is read at once where no link leads out of it, and goes by a look where one may", async () => {
    const drive = silentFolders(at("own", "1-edit", "out"));
    const own = ownFolder(at("own"), createFolderLooks({ files: drive.files, turn: createTurns() }));
    const plain = [at("own", "1-edit"), at("own", "1-edit", "src"), at("own", "2-gone", "src")];
    const linked = [
      at("own", "1-edit", "out"),
      at("own", "1-edit", "out", "deeper"),
      `${at("own", "1-edit", "out")}/..`,
    ];
    expect(plain.map(own.plain)).toEqual([true, true, true]);
    expect([...linked, at("app")].map(own.plain)).toEqual([false, false, false, false]);
    // One that can't be looked at at all is no reason to throw.
    expect(() => own.plain(at("own", "x".repeat(5_000)))).not.toThrow();

    await own.look([...plain, ...linked]);
    expect(drive.asked).not.toContain(at("own", "1-edit"));
    expect(plain.map(own.unsure)).toEqual([false, false, false]);
    // Where it leads can't be told yet.
    expect([own.unsure(linked[0]!), own.real(linked[0]!)]).toEqual([true, linked[0]]);
    await drive.release();
    await own.look(linked);
    expect([own.unsure(linked[0]!), own.real(linked[0]!)]).toEqual([false, at("app")]);
  });
});
