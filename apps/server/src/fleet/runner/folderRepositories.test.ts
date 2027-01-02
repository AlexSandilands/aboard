import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { browseDirectory } from "../../fs.ts";
import { createTurns, foldersBeingRead, type InTurn } from "./folderReads.ts";
import { withRepositories } from "./folderRepositories.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folders(...names: string[]): string {
  const root = mkdtempSync(join(tmpdir(), `${BRAND.id}-folders-`));
  dirs.push(root);
  for (const name of names) mkdirSync(join(root, name));
  return root;
}

describe("the folders of a listing", () => {
  it.skipIf(process.platform === "win32")("have the links to folders among them, looked in last", async () => {
    const root = folders("app", "zoo");
    const away = folders("closed", "open");
    for (const name of ["closed", "open"]) mkdirSync(join(away, name, ".git"));
    symlinkSync(join(away, "open"), join(root, "beside"));
    symlinkSync(join(away, "closed"), join(root, "kept"));
    symlinkSync(join(away, "nowhere"), join(root, "broken"));
    const closed = realpathSync(join(away, "closed"));
    const entries = await withRepositories(browseDirectory(root), { leaveClosed: (path) => path === closed });
    expect(entries.map((e) => [e.name, e.git])).toEqual([
      ["app", false],
      ["beside", true],
      ["kept", false],
      ["zoo", false],
    ]);
    // A link that doesn't answer takes nothing from the folders themselves.
    const stuck = createTurns();
    let reads = 0;
    let release!: () => void;
    const never = () => new Promise<never>((_, fail) => (release = () => fail(new Error("the drive is gone"))));
    const turn: InTurn = (ask, deadline, folder) => stuck(() => (++reads > 2 ? never() : ask()), deadline, folder);
    const listing = browseDirectory(root);
    const listed = await withRepositories(listing, { turn, ms: 50 });
    expect(listed.map((e) => e.name)).toEqual(["app", "zoo"]);
    // Only this one is asked about, as the list is the whole process's: other files' tests share it.
    const link = listing.links[0]!.fullPath;
    expect(foldersBeingRead()).toContain(link);
    release();
    await new Promise((done) => setTimeout(done));
    expect(foldersBeingRead()).not.toContain(link);
  });
});
