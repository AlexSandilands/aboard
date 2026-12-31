import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, FS_BROWSE_OPERATION, type FsBrowseResult } from "@repo/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { folderOperations } from "./folderOperations.ts";
import { createFolderGate, didntOpen, macAsksAbout, type FolderGate } from "./folderReads.ts";

const home = realpathSync.native(mkdtempSync(join(tmpdir(), `${BRAND.id}-reads-`)));
for (const name of ["Desktop", "Projects"]) mkdirSync(join(home, name, ".git"), { recursive: true });
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("opening a folder the user chose", () => {
  /** A gate whose `stuck` folders, and all in them, never open until they are released. */
  const gate = (platform: NodeJS.Platform, ...stuck: string[]) => gateOn((folder) => folder, platform, ...stuck);
  const gateOn = (drive: (folder: string) => string, platform: NodeJS.Platform, ...stuck: string[]) => {
    const opened: string[] = [];
    const releases: Array<() => void> = [];
    const opens = createFolderGate({
      ms: 50,
      home: "/Users/me",
      platform,
      drive: (folder) => Promise.resolve(drive(folder)),
      open: (folder) => {
        opened.push(folder);
        return stuck.some((s) => folder === s || folder.startsWith(`${s}/`))
          ? new Promise((done) => releases.push(done))
          : Promise.resolve();
      },
    });
    return {
      opens: (folder: string) => opens(folder),
      opened,
      release: () => releases.splice(0).forEach((done) => done()),
    };
  };

  it("gives up in time, and opens a folder once however often it is asked for", async () => {
    const { opens, opened, release } = gate("linux", "/stuck");
    expect(await Promise.all([opens("/stuck/a"), opens("/stuck/a")])).toEqual(["/stuck/a", "/stuck/a"]);
    expect(await opens("/stuck/a")).toBe("/stuck/a");
    expect(opened).toEqual(["/stuck/a"]);
    // Another folder still opens beside it.
    expect(await opens("/fine")).toBeNull();
    release();
    expect(await opens("/fine")).toBeNull();
  });

  it("never has more than two waiting, says which one is in the way, and goes on once one answers", async () => {
    const { opens, opened, release } = gate("linux", "/stuck");
    expect(await Promise.all(["/stuck/a", "/stuck/b", "/stuck/c", "/fine"].map(opens))).toEqual([
      "/stuck/a",
      "/stuck/b",
      "/stuck/a",
      "/stuck/a",
    ]);
    expect(opened).toEqual(["/stuck/a", "/stuck/b"]);
    release();
    expect(await opens("/fine")).toBeNull();
  });

  it("gives the folders of one dead drive one place, so those of others still open", async () => {
    const { opens, opened, release } = gateOn(
      (folder) => (folder.startsWith("/nas/") ? "nas" : folder),
      "linux",
      "/nas",
    );
    expect(await Promise.all(["/nas/a", "/nas/b", "/nas/c"].map(opens))).toEqual(["/nas/a", "/nas/b", "/nas/c"]);
    expect(opened).toEqual(["/nas/a"]);
    expect(await opens("/fine")).toBeNull();
    release();
    // Once it answers, each is opened itself.
    expect(await opens("/nas/b").then(() => opened)).toContain("/nas/b");
  });

  it("counts the search for a folder's drive as opening it, as that may never answer either", async () => {
    const searched: string[] = [];
    const opened: string[] = [];
    const releases: Array<() => void> = [];
    const opens = createFolderGate({
      ms: 50,
      home: "/Users/me",
      platform: "linux",
      drive: (folder) => {
        searched.push(folder);
        return folder.startsWith("/stuck/")
          ? new Promise((done) => releases.push(() => done(folder)))
          : Promise.resolve(folder);
      },
      open: (folder) => (opened.push(folder), Promise.resolve()),
    });
    const ask = () => Promise.all(["/stuck/a", "/stuck/a", "/stuck/b", "/stuck/c"].map((folder) => opens(folder)));
    expect(await ask()).toEqual(["/stuck/a", "/stuck/a", "/stuck/b", "/stuck/a"]);
    expect(await ask()).toEqual(["/stuck/a", "/stuck/a", "/stuck/b", "/stuck/a"]);
    // Two are out, however often they are asked for, so two of Node's four file threads are left.
    expect(searched).toEqual(["/stuck/a", "/stuck/b"]);
    expect(opened).toEqual([]);
    for (const release of releases.splice(0)) release();
    expect(await opens("/fine")).toBeNull();
    expect(opened).toContain("/stuck/a");
  });

  it("doesn't take a folder for open that found another opening on its drive", async () => {
    const { opens, opened } = gateOn(() => "nas", "linux", "/nas/a");
    const first = opens("/nas/a");
    expect(await Promise.all([opens("/nas/b"), opens("/nas/b")])).toEqual(["/nas/b", "/nas/b"]);
    expect(await first).toBe("/nas/a");
    expect(opened).toEqual(["/nas/a"]);
  });

  // Paths as a Mac has them, which Windows' own `resolve` would put on a drive.
  it.skipIf(process.platform === "win32")(
    "waits for one of macOS's pop-ups at a time, so the folders it doesn't ask about still open",
    async () => {
      const [documents, desktop] = ["/Users/me/Documents", "/Users/me/Desktop"];
      const { opens, opened, release } = gate("darwin", documents, desktop, "/Volumes/Work");
      const asked = [documents, `${documents}/app`, "/Users/me/documents/other", desktop, "/Volumes/Work/app"];
      expect(await Promise.all(asked.map(opens))).toEqual([asked[0], asked[1], asked[2], documents, documents]);
      expect(opened).toEqual([documents]);
      expect(await opens("/Users/me/Projects")).toBeNull();
      expect(await opens("/Users/me")).toBeNull();
      release();
      await new Promise((done) => setTimeout(done));
      expect(await opens(desktop)).toBe(desktop);
      // Asked about by the drive, not by the folder on it.
      release();
      await new Promise((done) => setTimeout(done));
      expect(await Promise.all([opens("/Volumes/Work/a"), opens("/Volumes/Work/b")])).toEqual([
        "/Volumes/Work/a",
        "/Volumes/Work/b",
      ]);
      expect(opened.filter((folder) => folder.startsWith("/Volumes"))).toEqual(["/Volumes/Work/a"]);
    },
  );

  it("names the folder in the way of another", () => {
    const shown = (folder: string) => folder.replace("/Users/me", "~");
    expect(didntOpen("/Users/me/Desktop", "/Users/me/Documents", shown, "darwin")).toBe(
      "~/Desktop has to wait: ~/Documents is still opening. macOS may be asking for permission on that Mac's screen: " +
        "answer it there, then try again",
    );
    expect(didntOpen("/fine", "/mnt/nas", shown, "linux")).toBe(
      "/fine has to wait: /mnt/nas is still opening; check the drive it is on, then try again",
    );
  });

  it("leaves a folder that isn't there to the check that says so", async () => {
    expect(await createFolderGate()(join(home, "nowhere"))).toBeNull();
    expect(await createFolderGate()(home)).toBeNull();
    // What else is asked of it is asked all the same.
    let asked = 0;
    expect(await createFolderGate()(join(home, "nowhere"), () => Promise.resolve(asked++))).toBeNull();
    expect(asked).toBe(1);
  });
});

describe("the folder picker on a Mac", () => {
  const browse = (path: string, gate?: FolderGate) => {
    const [operation] = folderOperations({
      runGit: async () => ({ code: 128, stdout: "", stderr: "" }),
      platform: "darwin",
      ...(gate ? { gate } : {}),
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
    await expect(browse("~/Desktop", (folder) => Promise.resolve(folder))).rejects.toThrow(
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
