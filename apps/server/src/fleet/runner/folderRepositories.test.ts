import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { browseDirectory } from "../../fs.ts";
import { testEnv } from "../../test/gitEnv.ts";
import { createTurns, type InTurn } from "./folderReads.ts";
import { originIn, withRepositories } from "./folderRepositories.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "init.defaultBranch=main", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    {
      cwd,
      env: testEnv(),
      stdio: "ignore",
    },
  );

function folders(...names: string[]): string {
  const root = mkdtempSync(join(tmpdir(), `${BRAND.id}-folders-`));
  dirs.push(root);
  for (const name of names) mkdirSync(join(root, name));
  return root;
}
const read = async (path: string) =>
  Object.fromEntries(
    (await withRepositories(browseDirectory(path))).map(({ name, git: inGit, repository }) => [
      name,
      [inGit, repository],
    ]),
  );

describe("the folders of a listing", () => {
  it("say which are repositories and what they are clones of", async () => {
    const root = folders("app", "alias", "local", "notes", "odd");
    for (const name of ["app", "alias", "local"]) git(join(root, name), "init", "--quiet");
    git(join(root, "app"), "remote", "add", "origin", "https://user:secret@GitHub.com/Acme/App.git");
    git(join(root, "alias"), "remote", "add", "upstream", "https://github.com/other/fork.git");
    git(join(root, "alias"), "remote", "add", "origin", "git@github-work:acme/tools.git");
    git(join(root, "app"), "commit", "--quiet", "--allow-empty", "-m", "x");
    git(join(root, "app"), "worktree", "add", "--quiet", join(root, "tree"));
    // A repository git can't read is still one.
    mkdirSync(join(root, "odd", ".git"));
    expect(await read(root)).toEqual({
      app: [true, "github.com/acme/app"],
      alias: [true, "github-work/acme/tools"],
      local: [true, null],
      notes: [false, null],
      odd: [true, null],
      tree: [true, null],
    });
  });

  it("are in the repository around them", async () => {
    const root = folders("web");
    git(root, "init", "--quiet");
    expect(await read(root)).toEqual({ web: [true, null] });
  });

  it("are all read in a folder with hundreds, in the order listed", async () => {
    const names = Array.from({ length: 300 }, (_, i) => `f${String(i).padStart(3, "0")}`);
    const root = folders(...names);
    writeFileSync(join(root, "f299", ".git"), "gitdir: elsewhere");
    const entries = await withRepositories(browseDirectory(root));
    expect(entries.map((e) => e.name)).toEqual(names);
    expect(entries.filter((e) => e.git).map((e) => e.name)).toEqual(["f299"]);
  });

  it("are looked in one at a time, and still listed when one doesn't answer", async () => {
    const root = folders("a", "b", "c");
    for (const name of ["a", "b", "c"]) mkdirSync(join(root, name, ".git"));
    const turns = createTurns();
    let reads = 0;
    // The second read never returns, as on a drive that is gone.
    const turn: InTurn = (ask, deadline) =>
      turns(() => (++reads === 2 ? new Promise<never>(() => {}) : ask()), deadline);
    const look = async () => (await withRepositories(browseDirectory(root), { turn, ms: 50 })).map((e) => e.git);
    expect(await look()).toEqual([true, false, false]);
    // Listing it again starts no other read beside the stuck one.
    expect(await look()).toEqual([false, false, false]);
    expect(reads).toBe(2);
  });

  it("aren't asked about one by one once the time is over, however many there are", async () => {
    const root = folders(...Array.from({ length: 500 }, (_, i) => `f${i}`));
    const turns = createTurns();
    let asked = 0;
    const turn: InTurn = (ask, deadline) => {
      asked++;
      return turns(() => (asked === 3 ? new Promise<never>(() => {}) : ask()), deadline);
    };
    expect(await withRepositories(browseDirectory(root), { turn, ms: 200 })).toHaveLength(500);
    expect(asked).toBe(3);
  });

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
    const turn: InTurn = (ask, deadline) => stuck(() => (++reads > 2 ? new Promise<never>(() => {}) : ask()), deadline);
    const listed = await withRepositories(browseDirectory(root), { turn, ms: 50 });
    expect(listed.map((e) => e.name)).toEqual(["app", "zoo"]);
  });

  it("stop being read once nobody waits for them", async () => {
    const root = folders("a");
    await expect(
      withRepositories(browseDirectory(root), { signal: AbortSignal.abort(new Error("stopped")) }),
    ).rejects.toThrow("stopped");
  });
});

describe("originIn", () => {
  it("reads the first URL of origin as git does, whatever else the file has", () => {
    const config =
      '[core]\n\tbare = false\n[remote "fork"]\n\turl = a\n[Remote "origin"]\n\tfetch = +refs\n\tURL = "b" ; mine\n\turl = c\n[branch "main"]\n\turl = d\n';
    expect(originIn(config)).toBe("b");
    expect(originIn('[remote "origin"]\n\turl = a\n\turl =\n\turl = b\n')).toBe("b");
    expect(originIn('[remote "origin"] url = a')).toBe("a");
    expect(originIn('[remote "Origin"]\n\turl = a')).toBe("");
    expect(originIn("")).toBe("");
  });
});
