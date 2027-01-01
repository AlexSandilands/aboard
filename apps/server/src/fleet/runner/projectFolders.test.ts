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
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { RunGit } from "../../integrations/backup/backup.ts";
import { testEnv } from "../../test/gitEnv.ts";
import { cloneProjectOperation, type OperationContext } from "./operations.ts";
import { createFolderLooks } from "./folderLooks.ts";
import {
  checkCheckout,
  checkCloneTarget,
  checkoutRepository,
  contains,
  isFullPath,
  projectFolderRefusal,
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
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  /** A checkout in Projects whose origin is `url`, or is what `config` writes as git's own file has it. */
  const checkout = (name: string, url: string | null, config?: string) => {
    const dir = repo(join(home, "Projects", name), url);
    made.push(dir);
    if (config) appendFileSync(join(dir, ".git", "config"), config);
    return dir;
  };
  const refused = async (input: string, error: string, remote = REMOTE) => {
    const { check, folder } = await checkCheckout(input, remote, rules);
    expect(check, `${input} for ${remote}`).toMatchObject({ ok: false, error });
    expect(folder).toBeNull();
  };

  it("takes the main checkout of the repository, however its folder and its origin are written", async () => {
    const app = join(home, "Projects", "app");
    for (const input of ["~/Projects/app", join(home, "app-link")]) {
      const { check, folder } = await checkCheckout(input, REMOTE, rules);
      expect(check, `checking ${input}`).toMatchObject({ ok: true, branch: "main", error: null });
      // Where a symlink leads, not the link.
      expect(folder, `checking ${input}`).toBe(app);
    }

    const origin = (line: string) => `[remote "origin"]\n\t${line}\n`;
    const mirrored = '[url "/srv/mirror/app.git"]\n\tinsteadOf = https://github.com/acme/app.git\n';
    const checkouts: Array<[remote: string, dir: string]> = [
      [REMOTE, checkout("tunnel", "ssh://git@ssh.github.com:443/acme/app.git")],
      ["forge/team/app", checkout("forge", "git@forge:team/app.git")],
      ["forge/team/app", checkout("short", "forge:team/app.git")],
      [REMOTE, checkout("quoted", null, origin('url = "https://github.com/acme/app.git"'))],
      [REMOTE, checkout("comment", null, origin("url = https://github.com/acme/app.git ; the main one"))],
      [REMOTE, checkout("continued", null, origin("url = https://github.com/acme/\\\napp.git"))],
      [
        REMOTE,
        checkout("cleared", null, origin("url = /srv/old.git\n\turl =\n\tURL = https://github.com/acme/app.git")),
      ],
      [REMOTE, checkout("rewritten", "https://github.com/acme/app.git", mirrored)],
    ];
    for (const [remote, dir] of checkouts) {
      expect(await checkoutRepository(dir, runGit), `the repository of ${dir}`).toBe(remote);
      expect((await checkCheckout(dir, remote, rules)).check, `checking ${dir}`).toMatchObject({ ok: true });
    }
  });

  it("refuses any other folder, and says what it is instead", async () => {
    await refused("~/Projects/other", "~/Projects/other is a clone of github.com/acme/other, not github.com/acme/app");
    await refused("~/Projects/plain", "~/Projects/plain isn't a git repository");
    await refused(
      "~/Projects/nameless",
      "~/Projects/nameless has no `origin` remote to check against github.com/acme/app",
    );
    await refused(
      "~/Projects/app-wt",
      "~/Projects/app-wt is a worktree of ~/Projects/app; choose the main checkout, ~/Projects/app",
    );
    await refused(
      "~/Projects/app/src",
      "~/Projects/app/src is inside the repository at ~/Projects/app; choose ~/Projects/app itself",
    );
    await refused(
      "~/.runner/repos/github.com-acme-app",
      "That folder is the runner's own (~/.runner); choose one of yours",
    );
    await refused("~", "That folder holds the runner's own data (~/.runner); choose the project's own folder");
    await refused("~/nowhere", "There's no folder ~/nowhere on engine");
    await refused("Projects/app", "Type the folder's full path, starting with / or ~");

    // Origins that only look like the repository's address.
    const unrelated = checkout("unrelated", "git@other:repo.git");
    await refused(unrelated, "~/Projects/unrelated is a clone of other/repo, not forge/team/app", "forge/team/app");
    const relative = checkout("relative", "github.com/acme/app.git");
    await refused(relative, "~/Projects/relative's origin, github.com/acme/app.git, names no repository");
    expect(await checkoutRepository(relative, runGit)).toBeNull();
    // Of several URLs git fetches from the first; the others are mirrors it only pushes to.
    const both = checkout("both", "https://github.com/acme/app.git");
    git(both, "remote", "set-url", "--add", "origin", "https://mirror.example/acme/app.git");
    expect([await checkoutRepository(both, runGit), await originOf(both, runGit)]).toEqual([REMOTE, REMOTE]);
    await refused(
      both,
      "~/Projects/both is a clone of github.com/acme/app, not mirror.example/acme/app",
      "mirror.example/acme/app",
    );
  });

  it("knows a main checkout from its worktree, its submodule and a folder inside it, wherever Git's own is", async () => {
    const root = join(home, "Projects", "separate");
    const main = join(root, "main");
    made.push(root);
    mkdirSync(root);
    git(root, "init", "--quiet", `--separate-git-dir=${join(root, "store.git")}`, main);
    git(main, "remote", "add", "origin", "https://github.com/acme/app.git");
    git(main, "commit", "--quiet", "--allow-empty", "-m", "first");
    git(main, "worktree", "add", "--quiet", "-b", "linked", join(root, "linked"));
    const other = join(home, "Projects", "other");
    git(main, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", other, "sub");
    git(join(main, "sub"), "remote", "set-url", "origin", "https://github.com/acme/other.git");
    // Not a repository, so git by itself would look further up.
    const broken = join(main, "broken");
    mkdirSync(join(broken, ".git"), { recursive: true });

    expect(await checkoutRepository(main, runGit)).toBe(REMOTE);
    expect((await checkCheckout(main, REMOTE, rules)).check.ok).toBe(true);
    for (const dir of [join(root, "linked"), join(main, "sub"), broken, join(home, "Projects", "app", "src")]) {
      expect(await checkoutRepository(dir, runGit), `the repository of ${dir}`).toBeNull();
    }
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

  it("clones the URL into the folder named, and leaves nothing behind when that fails", async () => {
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

    const failed = ctx({ path: "~/failed/app", url: "https://github.com/acme/app.git", remote: REMOTE }, (dest) => {
      mkdirSync(join(dest, ".git"), { recursive: true });
      return 128;
    });
    await expect(cloneProjectOperation(rules).run(failed.context)).rejects.toThrow(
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
});

describe("a folder project's folder", () => {
  it("is refused at a filesystem root, which holds the runner's own data", async () => {
    const own = mkdtempSync(join(tmpdir(), "own-"));
    try {
      const ownRules = { home: tmpdir(), forbidden: [own], machineName: () => "box" };
      const root = process.platform === "win32" ? own.slice(0, 3) : "/";
      const seen = await createFolderLooks().lookOpened(root);
      expect(projectFolderRefusal(root, seen, ownRules)).toMatch(/holds the runner's own data/);
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  });

  // Windows paths by their own rules, whatever this runs on.
  it("is a full path, and is held by every folder above it, on Windows as elsewhere", () => {
    expect(contains("/", "/home/me", "posix")).toBe(true);
    expect(contains("/home/me", "/home/me2", "posix")).toBe(false);
    expect(contains("C:\\", "c:\\Users\\me", "win32")).toBe(true);
    expect(contains("\\\\server\\share\\", "\\\\server\\share\\notes", "win32")).toBe(true);
    expect(contains("C:\\Users", "C:\\Users2", "win32")).toBe(false);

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
