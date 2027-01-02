import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { createFolderGate, foldersBeingRead } from "./folderReads.ts";
import { suggestCheckouts } from "./projectFolders.ts";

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

  // Paths as a Mac has them, which Windows' own `resolve` would put on a drive.
  it.skipIf(process.platform === "win32")(
    "waits for one of macOS's pop-ups at a time, so the folders it doesn't ask about still open",
    async () => {
      const [documents, desktop] = ["/Users/me/Documents", "/Users/me/Desktop"];
      const { opens, opened, release } = gate("darwin", documents, desktop, "/Volumes/Work");
      const asked = [documents, `${documents}/app`, "/Users/me/documents/other", desktop, "/Volumes/Work/app"];
      expect(await Promise.all(asked.map(opens))).toEqual([asked[0], asked[1], asked[2], documents, documents]);
      expect(opened).toEqual([documents]);
      expect(foldersBeingRead()).toContain(documents);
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
      release();
      await new Promise((done) => setTimeout(done));
      expect(foldersBeingRead()).not.toContain(documents);
      expect(foldersBeingRead()).not.toContain("/Volumes/Work/a");
    },
  );
});

describe("searching for clones", () => {
  it("names the folder that never answered for as long as its read is out", async () => {
    let release!: () => void;
    const readDir = () => new Promise<never[]>((done) => (release = () => done([])));
    const limits = { depth: 1, folders: 10, results: 1, ms: 50 };
    expect(await suggestCheckouts("github.com/me/app", { home, forbidden: [] }, limits, { readDir })).toEqual([]);
    expect(foldersBeingRead()).toContain(home);
    release();
    await new Promise((done) => setTimeout(done));
    expect(foldersBeingRead()).not.toContain(home);
  });
});
