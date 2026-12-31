import { execFile, execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunGit } from "../../integrations/backup/backup.ts";
import { testEnv } from "../../test/gitEnv.ts";
import { cloneProgress, cloneProjectOperation, type OperationContext } from "./operations.ts";
import { readFolder } from "./folderReads.ts";
import { createFolderLooks } from "./folderLooks.ts";
import {
  checkCheckout,
  checkCloneTarget,
  checkoutRepository,
  contains,
  expandHome,
  isFullPath,
  projectFolderRefusal,
  SCAN_LIMITS,
  shortenHome,
  suggestCheckouts,
  type FolderRules,
} from "./projectFolders.ts";
import { originOf } from "./t3Projects.ts";

const REMOTE = "github.com/acme/app";

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args],
    {
      cwd,
      env: testEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

const runGit: RunGit = (args, cwd) =>
  new Promise((resolve) => {
    execFile("git", args, { cwd, env: testEnv() }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }),
    );
  });

/** A repository at `dir` whose origin is `url`, with a commit. */
function repo(dir: string, url: string | null): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet");
  if (url) git(dir, "remote", "add", "origin", url);
  writeFileSync(join(dir, "README.md"), "hi\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "--quiet", "-m", "first");
  return dir;
}

let home: string;
let rules: FolderRules;

beforeAll(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "folders-")));
  repo(join(home, "Projects", "app"), "git@github.com:Acme/App.git");
  repo(join(home, "Projects", "other"), "https://github.com/acme/other.git");
  repo(join(home, "Projects", "nameless"), null);
  mkdirSync(join(home, "Projects", "plain"));
  git(join(home, "Projects", "app"), "worktree", "add", "--quiet", "-b", "wt", join(home, "Projects", "app-wt"));
  mkdirSync(join(home, "Projects", "app", "src"));
  symlinkSync(join(home, "Projects", "app"), join(home, "app-link"));
  // The runner's own data dir, with an old clone the runner made itself.
  repo(join(home, ".runner", "repos", "github.com-acme-app"), "https://github.com/acme/app.git");
  rules = {
    home,
    forbidden: [join(home, ".runner"), join(home, ".runner", "worktrees")],
    runGit,
    machineName: () => "engine",
  };
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("checking a folder for a project's checkout", () => {
  it("takes a main checkout whose origin names the same repository, whatever the URL's form", async () => {
    const { check, folder } = await checkCheckout("~/Projects/app", REMOTE, rules);
    expect(check).toEqual({ ok: true, path: "~/Projects/app", branch: "main", error: null });
    expect(folder).toBe(join(home, "Projects", "app"));
  });

  it("follows a symlink and records where it leads", async () => {
    const { check, folder } = await checkCheckout(join(home, "app-link"), REMOTE, rules);
    expect(check.ok).toBe(true);
    expect(folder).toBe(join(home, "Projects", "app"));
  });

  it.each([
    ["~/Projects/other", "~/Projects/other is a clone of github.com/acme/other, not github.com/acme/app"],
    ["~/Projects/plain", "~/Projects/plain isn't a git repository"],
    ["~/Projects/nameless", "~/Projects/nameless has no `origin` remote to check against github.com/acme/app"],
    [
      "~/Projects/app-wt",
      "~/Projects/app-wt is a worktree of ~/Projects/app; choose the main checkout, ~/Projects/app",
    ],
    [
      "~/Projects/app/src",
      "~/Projects/app/src is inside the repository at ~/Projects/app; choose ~/Projects/app itself",
    ],
    ["~/.runner/repos/github.com-acme-app", "That folder is the runner's own (~/.runner); choose one of yours"],
    ["~", "That folder holds the runner's own data (~/.runner); choose the project's own folder"],
    ["~/nowhere", "There's no folder ~/nowhere on engine"],
    ["Projects/app", "Type the folder's full path, starting with / or ~"],
  ])("refuses %s", async (input, error) => {
    const { check, folder } = await checkCheckout(input, REMOTE, rules);
    expect(check.ok).toBe(false);
    expect(check.error).toBe(error);
    expect(folder).toBeNull();
  });

  it("takes GitHub's SSH over the HTTPS port and a host with no dot for the repository they name", async () => {
    const tunnel = repo(join(home, "Projects", "tunnel"), "ssh://git@ssh.github.com:443/acme/app.git");
    expect((await checkCheckout(tunnel, REMOTE, rules)).check.ok).toBe(true);
    const forge = repo(join(home, "Projects", "forge"), "git@forge:team/app.git");
    expect((await checkCheckout(forge, "forge/team/app", rules)).check.ok).toBe(true);
    for (const dir of [tunnel, forge]) rmSync(dir, { recursive: true, force: true });
  });

  it("refuses an origin that names no address for a repository whose own has no dot in its host", async () => {
    const dir = repo(join(home, "Projects", "unrelated"), "git@other:repo.git");
    expect((await checkCheckout(dir, "forge/team/app", rules)).check).toMatchObject({
      ok: false,
      error: "~/Projects/unrelated is a clone of other/repo, not forge/team/app",
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses an origin that is a relative path, though it reads like the repository's address", async () => {
    const dir = repo(join(home, "Projects", "relative"), "github.com/acme/app.git");
    expect(await checkoutRepository(dir, runGit)).toBeNull();
    expect((await checkCheckout(dir, REMOTE, rules)).check).toMatchObject({
      ok: false,
      error: "~/Projects/relative's origin, github.com/acme/app.git, names no repository",
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it("takes git's short form with no user, and names the repository of one that is another's", async () => {
    const dir = repo(join(home, "Projects", "short"), "forge:team/app.git");
    expect(await checkoutRepository(dir, runGit)).toBe("forge/team/app");
    expect((await checkCheckout(dir, "forge/team/app", rules)).check.ok).toBe(true);
    expect((await checkCheckout(dir, REMOTE, rules)).check).toMatchObject({
      ok: false,
      error: "~/Projects/short is a clone of forge/team/app, not github.com/acme/app",
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["in quotes", 'url = "https://github.com/acme/app.git"'],
    ["with a comment after it", "url = https://github.com/acme/app.git ; the main one"],
    ["continued on a second line", "url = https://github.com/acme/\\\napp.git"],
    ["after others an empty one clears", "url = /srv/old.git\n\turl =\n\tURL = https://github.com/acme/app.git"],
  ])("reads an origin written %s as git does, for its repository and as a checkout of it", async (_, line) => {
    const dir = repo(join(home, "Projects", "written"), null);
    appendFileSync(join(dir, ".git", "config"), `[remote "origin"]\n\t${line}\n`);
    expect(await checkoutRepository(dir, runGit)).toBe(REMOTE);
    expect((await checkCheckout(dir, REMOTE, rules)).check.ok).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("goes by the first of several URLs, which git fetches from, and not by a mirror it only pushes to", async () => {
    const dir = repo(join(home, "Projects", "both"), "https://github.com/acme/app.git");
    git(dir, "remote", "set-url", "--add", "origin", "https://mirror.example/acme/app.git");
    expect(await checkoutRepository(dir, runGit)).toBe(REMOTE);
    expect(await originOf(dir, runGit)).toBe(REMOTE);
    expect((await checkCheckout(dir, REMOTE, rules)).check.ok).toBe(true);
    expect((await checkCheckout(dir, "mirror.example/acme/app", rules)).check).toMatchObject({
      ok: false,
      error: "~/Projects/both is a clone of github.com/acme/app, not mirror.example/acme/app",
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it("takes a main checkout whose Git directory is elsewhere, and neither its worktree nor its submodule", async () => {
    const root = join(home, "Projects", "separate");
    const main = join(root, "main");
    mkdirSync(root);
    git(root, "init", "--quiet", `--separate-git-dir=${join(root, "store.git")}`, main);
    git(main, "remote", "add", "origin", "https://github.com/acme/app.git");
    git(main, "commit", "--quiet", "--allow-empty", "-m", "first");
    git(main, "worktree", "add", "--quiet", "-b", "linked", join(root, "linked"));
    const other = join(home, "Projects", "other");
    git(main, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", other, "sub");
    git(join(main, "sub"), "remote", "set-url", "origin", "https://github.com/acme/other.git");

    expect(await checkoutRepository(main, runGit)).toBe(REMOTE);
    expect((await checkCheckout(main, REMOTE, rules)).check.ok).toBe(true);
    expect(await checkoutRepository(join(root, "linked"), runGit)).toBeNull();
    expect(await checkoutRepository(join(main, "sub"), runGit)).toBeNull();
    rmSync(root, { recursive: true, force: true });
  });

  it("tells a folder with no repository from one it can't look at", async () => {
    expect(await checkoutRepository(join(home, "Projects", "plain"), runGit)).toBeNull();
    expect(await checkoutRepository(join(home, "Projects", "nameless"), runGit)).toBeNull();
    await expect(checkoutRepository(join(home, "Projects", "gone"), runGit)).rejects.toThrow("ENOENT");
    const dir = repo(join(home, "Projects", "unreadable"), "https://github.com/acme/app.git");
    appendFileSync(join(dir, ".git", "config"), "[broken\n");
    await expect(checkoutRepository(dir, runGit)).rejects.toThrow("bad config line");
    // Its Git directory is somewhere that isn't there now.
    rmSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, ".git"), "gitdir: /nowhere/app.git\n");
    await expect(checkoutRepository(dir, runGit)).rejects.toThrow(/not a git repository|valid repository/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("doesn't take the repository around a folder for the folder's own", async () => {
    // Not a repository, so git by itself would look further up.
    const dir = join(home, "Projects", "app", "broken");
    mkdirSync(join(dir, ".git"), { recursive: true });
    expect(await checkoutRepository(dir, runGit)).toBeNull();
    expect(await checkoutRepository(join(home, "Projects", "app", "src"), runGit)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads origin as configured, not as an insteadOf rewrite would send it", async () => {
    const dir = repo(join(home, "Projects", "mirrored"), "https://github.com/acme/app.git");
    git(dir, "config", "url./srv/mirror/app.git.insteadOf", "https://github.com/acme/app.git");
    expect((await checkCheckout(dir, REMOTE, rules)).check.ok).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes paths under the home folder with ~, and expands ~ back", () => {
    expect(shortenHome(join(home, "a", "b"), home)).toBe("~/a/b");
    expect(shortenHome("/srv/app", home)).toBe("/srv/app");
    expect(expandHome("~/a", home)).toBe(join(home, "a"));
    expect(expandHome("~", home)).toBe(home);
  });
});

describe("a chosen folder that doesn't open", () => {
  const stuck = (platform: NodeJS.Platform): FolderRules => ({
    ...rules,
    platform,
    gate: (folder) => Promise.resolve(folder === join(home, "Projects") ? folder : null),
    runGit: () => Promise.reject(new Error("git was asked")),
  });

  it("is refused with what to do, before anything else reads it", async () => {
    const asked =
      "didn't open. macOS may be asking for permission on that Mac's screen: answer it there, then try again";
    expect(await checkCheckout("~/Projects", REMOTE, stuck("darwin"))).toEqual({
      check: { ok: false, path: null, branch: null, error: `~/Projects ${asked}` },
      folder: null,
    });
    // A clone's new folder is made in it.
    expect((await checkCloneTarget("~/Projects/new/app", stuck("darwin"))).error).toBe(`~/Projects ${asked}`);
    // Asked of the typed folder first: looking for it alone holds the runner on a drive that doesn't answer.
    const asks: string[] = [];
    const gate = (folder: string) => (asks.push(folder), Promise.resolve(folder));
    expect((await checkCloneTarget("~/gone/app", { ...rules, gate })).error).toMatch("~/gone/app didn't open");
    expect(asks).toEqual([join(home, "gone", "app")]);
    expect((await checkCheckout("~/Projects", REMOTE, stuck("linux"))).check.error).toBe(
      "~/Projects didn't open in time; check the drive it is on, then try again",
    );
  });
});

describe("where a clone may go", () => {
  it("takes a new or empty folder, and refuses one with files, a file, or the runner's own", async () => {
    mkdirSync(join(home, "empty"));
    expect(await checkCloneTarget("~/new/app", rules)).toEqual({ error: null, folder: join(home, "new", "app") });
    expect((await checkCloneTarget("~/empty", rules)).error).toBeNull();
    expect((await checkCloneTarget("~/Projects/app", rules)).error).toBe(
      "~/Projects/app isn't empty; choose a new folder",
    );
    expect((await checkCloneTarget("~/Projects/app/README.md", rules)).error).toBe(
      "~/Projects/app/README.md is a file",
    );
    expect((await checkCloneTarget("~/.runner/repos/x", rules)).error).toMatch(/runner's own/);
    expect((await checkCloneTarget("relative", rules)).error).toMatch(/full path/);
  });
});

describe("suggesting folders", () => {
  it("finds main checkouts of the repository under home, and nothing hidden, linked or the runner's", async () => {
    repo(join(home, "code", "acme", "app"), "https://github.com/acme/app");
    repo(join(home, "node_modules", "app"), "https://github.com/acme/app");
    const found = await suggestCheckouts(REMOTE, rules);
    expect(found.sort()).toEqual(["~/Projects/app", "~/code/acme/app"]);
  });

  it("stops at its limits", async () => {
    expect(await suggestCheckouts(REMOTE, rules, { depth: 4, folders: 4_000, ms: 2_000, results: 1 })).toHaveLength(1);
    // ~/Projects/app is two folders down; a walk of one level finds nothing.
    expect(await suggestCheckouts(REMOTE, rules, { depth: 1, folders: 4_000, ms: 2_000, results: 8 })).toEqual([]);
    expect(await suggestCheckouts(REMOTE, rules, { depth: 4, folders: 2, ms: 2_000, results: 8 })).toEqual([]);
  });
});

describe("suggesting folders beside one that doesn't answer", () => {
  let stuckHome: string;
  let release: () => void;
  let waiting: number;
  beforeAll(() => {
    stuckHome = realpathSync.native(mkdtempSync(join(tmpdir(), "stuck-")));
    repo(join(stuckHome, "app"), "https://github.com/acme/app.git");
    // Read after `app` and before `z/app`, being a level up from it.
    mkdirSync(join(stuckHome, "drive"));
    repo(join(stuckHome, "z", "app"), "https://github.com/acme/app.git");
  });
  afterAll(() => rmSync(stuckHome, { recursive: true, force: true }));

  const search = (ms: number) =>
    suggestCheckouts(
      REMOTE,
      { home: stuckHome, forbidden: [] },
      { ...SCAN_LIMITS, ms },
      {
        readDir: async (dir) => {
          // By name, whatever order the disk lists them in.
          if (dir !== join(stuckHome, "drive"))
            return (await readFolder(dir)).sort((a, b) => a.name.localeCompare(b.name));
          waiting++;
          return new Promise((done) => (release = () => done([])));
        },
      },
    );

  it("answers at the limit with what it found, and only one search waits for that folder", async () => {
    waiting = 0;
    const started = Date.now();
    const answers = await Promise.all([search(200), search(200), search(200), search(200)]);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(answers[0]).toEqual(["~/app"]);
    await search(50);
    expect(waiting).toBe(1);
    // Once it answers, the next search reads on.
    release();
    await new Promise((done) => setTimeout(done));
    const later = search(2_000);
    await expect.poll(() => waiting).toBe(2);
    release();
    expect((await later).sort()).toEqual(["~/app", "~/z/app"]);
  });
});

describe("suggesting folders on a Mac", () => {
  const PERSONAL = ["Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures", "Public"];
  let mac: string;
  beforeAll(() => {
    mac = realpathSync.native(mkdtempSync(join(tmpdir(), "mac-")));
    for (const name of PERSONAL) repo(join(mac, name, "app"), "https://github.com/acme/app.git");
    repo(join(mac, "Projects", "Music"), "https://github.com/acme/app.git");
  });
  afterAll(() => rmSync(mac, { recursive: true, force: true }));

  /** The folders a search on `platform` opened, and what it found. */
  const search = async (platform: NodeJS.Platform) => {
    const opened: string[] = [];
    const found = await suggestCheckouts(REMOTE, { home: mac, forbidden: [] }, SCAN_LIMITS, {
      platform,
      readDir: (dir) => {
        opened.push(shortenHome(dir, mac));
        return readFolder(dir);
      },
    });
    return { opened, found: found.sort() };
  };

  it("never opens the home folder's own folders macOS asks about, and still searches others of the same name", async () => {
    const { opened, found } = await search("darwin");
    expect(opened.sort()).toEqual(["~", "~/Projects", "~/Projects/Music"]);
    expect(found).toEqual(["~/Projects/Music"]);
  });

  it.each(["linux", "win32"] as const)("searches them on %s, where nothing asks", async (platform) => {
    const { found } = await search(platform);
    expect(found).toEqual(expect.arrayContaining(["~/Desktop/app", "~/Documents/app", "~/Projects/Music"]));
  });
});

describe("cloning a project", () => {
  const ctx = (
    args: { path: string; url: string; remote: string },
    clone: (dest: string, onOutput?: (text: string) => void) => number,
  ) => {
    const updates: Array<Record<string, unknown>> = [];
    const calls: string[][] = [];
    const context: OperationContext<typeof args> = {
      args,
      cwd: home,
      signal: new AbortController().signal,
      update: (patch) => updates.push(patch),
      exec: (exe, argv, opts) => {
        calls.push([exe, ...argv]);
        const code = clone(argv.at(-1)!, opts?.onOutput);
        return Promise.resolve({
          exitCode: code,
          output: code === 0 ? "" : "Cloning...\nfatal: Authentication failed",
          stdout: "",
          stdoutTruncated: false,
          timedOut: false,
        });
      },
    };
    return { context, updates, calls };
  };

  it("clones the URL into the folder named, reporting git's progress", async () => {
    const { context, updates, calls } = ctx(
      { path: "~/fresh/app", url: "https://github.com/acme/app.git", remote: REMOTE },
      (dest, onOutput) => {
        mkdirSync(join(dest, ".git"), { recursive: true });
        onOutput?.("Cloning into 'app'...\rReceiving objects:  42% (42/100), 1.00 MiB | 2.00 MiB/s\r");
        return 0;
      },
    );
    const result = await cloneProjectOperation(rules).run(context);
    expect(result).toEqual({ path: "~/fresh/app" });
    expect(calls[0]).toEqual([
      "git",
      "clone",
      "--progress",
      "--",
      "https://github.com/acme/app.git",
      join(home, "fresh", "app"),
    ]);
    expect(updates).toEqual([{ progress: "Receiving objects:  42% (42/100)" }]);
  });

  it("leaves nothing behind when the clone fails", async () => {
    const { context } = ctx(
      { path: "~/failed/app", url: "https://github.com/acme/app.git", remote: REMOTE },
      (dest) => {
        mkdirSync(join(dest, ".git"), { recursive: true });
        return 128;
      },
    );
    await expect(cloneProjectOperation(rules).run(context)).rejects.toThrow(
      "Couldn't clone https://github.com/acme/app.git: Authentication failed",
    );
    expect(existsSync(join(home, "failed", "app"))).toBe(false);
    // An empty folder the user named is kept, emptied.
    mkdirSync(join(home, "kept"));
    const again = ctx({ path: "~/kept", url: "https://github.com/acme/app.git", remote: REMOTE }, (dest) => {
      mkdirSync(join(dest, ".git"), { recursive: true });
      return 128;
    });
    await expect(cloneProjectOperation(rules).run(again.context)).rejects.toThrow("Couldn't clone");
    expect(readdirSync(join(home, "kept"))).toEqual([]);
  });

  it.each([
    ["https://github.com/acme/other.git", "isn't a URL of github.com/acme/app"],
    ["ext::sh -c touch% /tmp/x", "isn't a URL of github.com/acme/app"],
    ["--upload-pack=x@github.com:acme/app", "isn't a URL of github.com/acme/app"],
  ])("refuses %s, running nothing", async (url, error) => {
    const { context, calls } = ctx({ path: "~/refused/app", url, remote: REMOTE }, () => 0);
    await expect(cloneProjectOperation(rules).run(context)).rejects.toThrow(error);
    expect(calls).toEqual([]);
  });

  it("refuses a folder that isn't empty, running nothing", async () => {
    const { context, calls } = ctx(
      { path: "~/Projects/app", url: "https://github.com/acme/app.git", remote: REMOTE },
      () => 0,
    );
    await expect(cloneProjectOperation(rules).run(context)).rejects.toThrow("isn't empty");
    expect(calls).toEqual([]);
  });

  it("reads git's last percentage", () => {
    expect(cloneProgress("remote: Counting objects: 100% (5/5), done.\nReceiving objects:  12% (1/8)\r")).toBe(
      "Receiving objects:  12% (1/8)",
    );
    expect(cloneProgress("Cloning into 'app'...")).toBeNull();
  });
});

describe("a folder project's folder", () => {
  it("is refused at a filesystem root, which holds the runner's own data", async () => {
    const own = mkdtempSync(join(tmpdir(), "own-"));
    try {
      const ownRules = { home: tmpdir(), forbidden: [own], machineName: () => "box" };
      const root = process.platform === "win32" ? own.slice(0, 3) : "/";
      const seen = await createFolderLooks().lookOpened(root);
      expect(projectFolderRefusal(root, seen!, ownRules)).toMatch(/holds the runner's own data/);
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  });

  it("knows a root holds every folder on it, on Windows as elsewhere", () => {
    expect(contains("/", "/home/me", "posix")).toBe(true);
    expect(contains("/home/me", "/home/me2", "posix")).toBe(false);
    expect(contains("C:\\", "c:\\Users\\me", "win32")).toBe(true);
    expect(contains("\\\\server\\share\\", "\\\\server\\share\\notes", "win32")).toBe(true);
    expect(contains("C:\\Users", "C:\\Users2", "win32")).toBe(false);
  });

  it("must be a full path: on Windows with its drive or share, not one relative to the current drive", () => {
    expect(isFullPath("/home/me/notes", "posix")).toBe(true);
    expect(isFullPath("notes", "posix")).toBe(false);
    expect(isFullPath("C:\\notes", "win32")).toBe(true);
    expect(isFullPath("c:/notes", "win32")).toBe(true);
    expect(isFullPath("\\\\server\\share\\notes", "win32")).toBe(true);
    expect(isFullPath("\\notes", "win32")).toBe(false);
    expect(isFullPath("/notes", "win32")).toBe(false);
    expect(isFullPath("C:notes", "win32")).toBe(false);
  });
});
