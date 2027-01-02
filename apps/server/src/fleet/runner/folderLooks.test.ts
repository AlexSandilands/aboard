import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { folderKey } from "../../sail/worktrees.ts";
import { silentFolders } from "../../test/silentFolders.ts";
import { createFolderLooks, ownFolder } from "./folderLooks.ts";
import { createTurns, foldersBeingRead } from "./folderReads.ts";

const home = realpathSync.native(mkdtempSync(join(tmpdir(), `${BRAND.id}-looks-`)));
const at = (...parts: string[]) => join(home, ...parts);
mkdirSync(at("notes", "child"), { recursive: true });
mkdirSync(at("nas"));
mkdirSync(at("app"));
writeFileSync(at("file.txt"), "");
symlinkSync(at("notes", "child"), at("alias"), "junction");
symlinkSync(at("nowhere"), at("dangling"), "junction");
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("looking folders up", () => {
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
    // Named for as long as the read is out, not only while it is waited for.
    expect(foldersBeingRead()).toContain(at("nas"));
    await drive.release();
    expect(foldersBeingRead()).not.toContain(at("nas"));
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
