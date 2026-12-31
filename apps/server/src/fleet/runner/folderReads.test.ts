import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, FS_BROWSE_OPERATION, type FsBrowseResult } from "@repo/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { folderOperations } from "./folderOperations.ts";
import { createFolderGate, macAsksAbout, type FolderOpens } from "./folderReads.ts";

const home = realpathSync.native(mkdtempSync(join(tmpdir(), `${BRAND.id}-reads-`)));
for (const name of ["Desktop", "Projects"]) mkdirSync(join(home, name, ".git"), { recursive: true });
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("opening a folder the user chose", () => {
  /** A gate whose folders under `/stuck` never open until they are released. */
  const gate = () => {
    const opened: string[] = [];
    const releases: Array<() => void> = [];
    const opens = createFolderGate({
      ms: 50,
      open: (folder) => {
        opened.push(folder);
        return folder.startsWith("/stuck") ? new Promise((done) => releases.push(done)) : Promise.resolve();
      },
    });
    return { opens, opened, release: () => releases.splice(0).forEach((done) => done()) };
  };

  it("gives up in time, and opens a folder once however often it is asked for", async () => {
    const { opens, opened, release } = gate();
    expect(await Promise.all([opens("/stuck/a"), opens("/stuck/a")])).toEqual([false, false]);
    expect(await opens("/stuck/a")).toBe(false);
    expect(opened).toEqual(["/stuck/a"]);
    // Another folder still opens beside it.
    expect(await opens("/fine")).toBe(true);
    release();
    expect(await opens("/fine")).toBe(true);
  });

  it("never has more than two waiting, and goes on once one answers", async () => {
    const { opens, opened, release } = gate();
    expect(await Promise.all(["/stuck/a", "/stuck/b", "/stuck/c", "/fine"].map(opens))).toEqual(Array(4).fill(false));
    expect(opened).toEqual(["/stuck/a", "/stuck/b"]);
    release();
    expect(await opens("/fine")).toBe(true);
  });

  it("leaves a folder that isn't there to the check that says so", async () => {
    expect(await createFolderGate()(join(home, "nowhere"))).toBe(true);
    expect(await createFolderGate()(home)).toBe(true);
  });
});

describe("the folder picker on a Mac", () => {
  const browse = (path: string, opens?: FolderOpens) => {
    const [operation] = folderOperations({
      runGit: async () => ({ code: 128, stdout: "", stderr: "" }),
      platform: "darwin",
      ...(opens ? { opens } : {}),
    });
    return operation!.run({
      args: FS_BROWSE_OPERATION.args.parse({ path }),
      cwd: home,
      signal: new AbortController().signal,
      update: () => {},
      exec: () => Promise.reject(new Error("nothing is run")),
    }) as Promise<FsBrowseResult>;
  };

  it("lists the home folder without looking inside those macOS asks about", async () => {
    const { entries } = await browse("");
    expect(entries.map(({ name, git }) => [name, git])).toEqual([
      ["Desktop", false],
      ["Projects", true],
    ]);
  });

  it("says macOS may be asking when a folder doesn't open", async () => {
    await expect(browse("~/Desktop", () => Promise.resolve(false))).rejects.toThrow(
      "~/Desktop didn't open. macOS may be asking for permission on that Mac's screen: answer it there, then try again",
    );
  });
});

describe("the folders macOS asks about", () => {
  it("are the home folder's own, on a Mac only", () => {
    expect(macAsksAbout(join(home, "Music"), home, "darwin")).toBe(true);
    expect(macAsksAbout(join(home, "Projects", "Music"), home, "darwin")).toBe(false);
    expect(macAsksAbout(join(home, "Music"), home, "linux")).toBe(false);
  });
});
