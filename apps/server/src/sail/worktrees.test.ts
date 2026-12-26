import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { BRAND, brandEnv } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultRunGit } from "../integrations/backup/backup.ts";
import { childEnvironment } from "../integrations/childEnv.ts";
import { createGitFixture, git } from "../test/gitRepo.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import {
  armPushGuard,
  checkPushGuard,
  configGuardEnv,
  folderGuardEnv,
  GUARD_HOOK_NAME,
  probeHooksWithGit,
  type ProbeHooks,
  type PushGuard,
} from "./pushGuard.ts";
import { canonicalPath, createWorktree, folderKey, isInside, removeWorktree, type Worktree } from "./worktrees.ts";

const RUN_ID = "abcdef12-3456-4789-8abc-def012345678";

/** Whether this machine's git runs config-based hooks (`hook.<name>.command`, newer git), as the guard's probe asks. */
const configHooksSupported = (() => {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-hooks-probe-`));
  try {
    git(dir, "init", "--quiet");
    const listed = execFileSync("git", ["hook", "list", "pre-push"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: childEnvironment(configGuardEnv("/x/pre-push", "/x/hooks")),
    });
    return listed.split(/\r?\n/).includes(GUARD_HOOK_NAME);
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

// Real git processes are slow on a loaded Windows machine.
describe("Sail worktrees", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  let repo: ReturnType<typeof createGitFixture>;
  // The first fixture in a file builds the template repositories, a dozen git processes.
  beforeEach(() => {
    repo = createGitFixture();
  }, PROCESS_TEST_TIMEOUT);
  afterEach(() => repo.cleanup());

  const make = (extra: { baseRef?: string; branch?: string; root?: string } = {}) =>
    createWorktree(defaultRunGit, {
      repo: repo.checkout,
      root: extra.root ?? repo.worktrees,
      taskNumber: 7,
      runId: RUN_ID,
      ...extra,
    });

  it("starts a new untracked branch from origin's default branch, outside the checkout", async () => {
    const wt = await make();
    expect(wt).toMatchObject({ branch: "sail/7-abcdef12", pushTo: "sail/7-abcdef12", defaultBranch: "main" });
    expect(wt.path).toBe(join(repo.worktrees, "app", "7-abcdef12"));
    expect(git(wt.path, "rev-parse", "HEAD")).toBe(git(repo.checkout, "rev-parse", "origin/main"));
    expect(git(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("sail/7-abcdef12");
    // No upstream, so a bare `git push` can't land on main.
    expect(() => git(wt.path, "rev-parse", "--abbrev-ref", "@{upstream}")).toThrow("no upstream");
    // The user's checkout is untouched.
    expect(git(repo.checkout, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  });

  it("starts from a base ref and deletes its branch when it has nothing of its own", async () => {
    const wt = await make({ baseRef: "origin/feature" });
    expect(wt.pushTo).toBe(wt.branch);
    expect(existsSync(join(wt.path, "feature.txt"))).toBe(true);
    // From `feature`, which main doesn't have: `git branch -d` would call it unmerged.
    expect(await removeWorktree(defaultRunGit, wt.path)).toBe("removed");
    expect(git(repo.checkout, "branch", "--list", "sail/*")).toBe("");
  });

  it("refuses the default branch, option-like refs, unknown branches and folders in the checkout", async () => {
    await expect(make({ branch: "main" })).rejects.toThrow("default branch (main)");
    await expect(make({ branch: "--upload-pack=x" })).rejects.toThrow("Not a branch name");
    await expect(make({ baseRef: "-b" })).rejects.toThrow("Not a branch name");
    await expect(make({ branch: "nope" })).rejects.toThrow("No branch nope");
    await expect(make({ root: join(repo.checkout, ".wt") })).rejects.toThrow("overlaps the checkout");
    await expect(make({ root: repo.root })).rejects.toThrow("overlaps the checkout");
    await expect(
      createWorktree(defaultRunGit, { repo: repo.origin, root: repo.worktrees, taskNumber: 1, runId: RUN_ID }),
    ).rejects.toThrow("isn't a git repository");
    await expect(
      createWorktree(defaultRunGit, { repo: repo.worktrees, root: repo.root, taskNumber: 1, runId: RUN_ID }),
    ).rejects.toThrow("doesn't exist");
  });

  it("removes clean worktrees and their merged branch, and keeps dirty ones", async () => {
    const wt = await make();
    writeFileSync(join(wt.path, "wip.txt"), "unsaved\n");
    expect(await removeWorktree(defaultRunGit, wt.path)).toBe("dirty");
    expect(existsSync(wt.path)).toBe(true);

    git(wt.path, "clean", "--quiet", "-f");
    expect(await removeWorktree(defaultRunGit, wt.path)).toBe("removed");
    expect(existsSync(wt.path)).toBe(false);
    expect(git(repo.checkout, "branch", "--list", "sail/*")).toBe("");
    expect(await removeWorktree(defaultRunGit, wt.path)).toBe("missing");
  });

  it("keeps a branch with unmerged commits when its worktree goes", async () => {
    const wt = await make();
    writeFileSync(join(wt.path, "work.txt"), "done\n");
    git(wt.path, "add", "work.txt");
    git(wt.path, "commit", "--quiet", "-m", "work");
    expect(await removeWorktree(defaultRunGit, wt.path)).toBe("removed");
    expect(git(repo.checkout, "branch", "--list", "sail/*")).toContain("sail/7-abcdef12");
  });

  it("deletes a branch whose commits are all pushed", async () => {
    const wt = await make({ baseRef: "feature" });
    writeFileSync(join(wt.path, "work.txt"), "done\n");
    git(wt.path, "add", "work.txt");
    git(wt.path, "commit", "--quiet", "-m", "work");
    git(wt.path, "push", "--quiet", "origin", wt.branch);
    expect(await removeWorktree(defaultRunGit, wt.path)).toBe("removed");
    expect(git(repo.checkout, "branch", "--list", "sail/*")).toBe("");
  });

  it("keeps a worktree with commits of its own when asked for empty ones only", async () => {
    const wt = await make();
    writeFileSync(join(wt.path, "work.txt"), "done\n");
    git(wt.path, "add", "work.txt");
    git(wt.path, "commit", "--quiet", "-m", "work");
    expect(await removeWorktree(defaultRunGit, wt.path, { onlyEmpty: true })).toBe("has commits");
    expect(existsSync(wt.path)).toBe(true);
    git(wt.path, "reset", "--quiet", "--hard", "HEAD~1");
    expect(await removeWorktree(defaultRunGit, wt.path, { onlyEmpty: true })).toBe("removed");
    expect(git(repo.checkout, "branch", "--list", "sail/*")).toBe("");
  });

  describe("the push guard", () => {
    it("passes core.hooksPath on as one quoted key=value", () => {
      expect(folderGuardEnv("C:/w/.git/worktrees/x/sail-hooks")).toEqual({
        GIT_CONFIG_PARAMETERS: "'core.hooksPath=C:/w/.git/worktrees/x/sail-hooks'",
      });
      expect(folderGuardEnv("/r/it's/hooks").GIT_CONFIG_PARAMETERS).toBe("'core.hooksPath=/r/it'\\''s/hooks'");
    });

    it("passes the config hook on switched on by name and for pre-push, with the folder guard as a backstop", () => {
      const name = GUARD_HOOK_NAME;
      expect(
        configGuardEnv("C:/my repo/.git/x-guard/pre-push", "C:/my repo/.git/sail-hooks").GIT_CONFIG_PARAMETERS,
      ).toBe(
        `'core.hooksPath=C:/my repo/.git/sail-hooks' 'hook.${name}.event=pre-push' 'hook.${name}.command='\\''C:/my repo/.git/x-guard/pre-push'\\''' 'hook.${name}.enabled=true' 'hook.pre-push.enabled=true'`,
      );
    });

    const guarded = (repoPath = repo.checkout, prBase?: string) =>
      createWorktree(defaultRunGit, {
        repo: repoPath,
        root: repo.worktrees,
        taskNumber: 7,
        runId: RUN_ID,
        pushGuard: true,
        prBase,
      });

    describe("picking how the agent's git runs it", () => {
      let guard: PushGuard;
      beforeEach(async () => {
        guard = (await guarded()).pushGuard!;
      });
      const pick = async (probe: ProbeHooks) => (await armPushGuard(guard, probe)).mode;

      it("uses the config guard only when git lists it for pre-push", async () => {
        expect(await pick(async () => ({ code: 0, stdout: `${GUARD_HOOK_NAME}\nhook from hookdir\n` }))).toBe("config");
        expect(await pick(async () => ({ code: 0, stdout: `${GUARD_HOOK_NAME}\r\n` }))).toBe("config");
      });

      it("falls back to the folder guard on anything else, never to none", async () => {
        // An older git: no `git hook list`, or a list that leaves the config hook out.
        expect(await pick(async () => ({ code: 129, stdout: "" }))).toBe("folder");
        expect(await pick(async () => ({ code: 0, stdout: "hook from hookdir\n" }))).toBe("folder");
        expect(await pick(async () => ({ code: 0, stdout: `${GUARD_HOOK_NAME}-other\n` }))).toBe("folder");
        // git couldn't be run, or the probe broke.
        expect(await pick(async () => null)).toBe("folder");
        expect(
          await pick(async () => {
            throw new Error("spawn failed");
          }),
        ).toBe("folder");
      });

      it("asks git with the environment the agent gets, in the worktree", async () => {
        // The server's own git config and variables are the board's: the agent never sees them, so nor does the probe.
        const token = brandEnv("TOKEN");
        const saved = { params: process.env.GIT_CONFIG_PARAMETERS, token: process.env[token] };
        process.env.GIT_CONFIG_PARAMETERS = "'core.hooksPath=/parent/hooks'";
        process.env[token] = "secret";
        const asked: Array<{ cwd: string; env: NodeJS.ProcessEnv }> = [];
        try {
          const armed = await armPushGuard(guard, async (cwd, env) => {
            asked.push({ cwd, env });
            return null;
          });
          expect(armed.env).toEqual(folderGuardEnv(guard.folder));
        } finally {
          for (const [key, value] of [
            ["GIT_CONFIG_PARAMETERS", saved.params],
            [token, saved.token],
          ] as const) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
        }
        expect(asked.map((a) => a.cwd)).toEqual([guard.worktree]);
        expect(asked[0]!.env.GIT_CONFIG_PARAMETERS).toBe(
          configGuardEnv(guard.hook, guard.folder).GIT_CONFIG_PARAMETERS,
        );
        expect(asked[0]!.env).not.toHaveProperty(token);
      });

      it("matches what this machine's git can do", async () => {
        expect(await pick(probeHooksWithGit)).toBe(configHooksSupported ? "config" : "folder");
      });
    });

    it("puts back a guard that was written over, and says so", async () => {
      const wt = await guarded();
      const guard = wt.pushGuard!;
      expect(checkPushGuard(guard)).toBe(false);
      writeFileSync(join(guard.folder, "pre-push"), "#!/bin/sh\nexit 0\n");
      expect(checkPushGuard(guard)).toBe(true);
      expect(readFileSync(join(guard.folder, "pre-push"), "utf8")).toContain("Sail refused this push");
      expect(checkPushGuard(guard)).toBe(false);
      rmSync(guard.hook);
      const armed = await armPushGuard(guard, async () => ({ code: 0, stdout: `${GUARD_HOOK_NAME}\n` }));
      expect(armed).toMatchObject({ mode: "config", replaced: true });
      expect(readFileSync(guard.hook, "utf8")).toContain("Sail refused this push");
    });

    it("counts only the guard the mode relies on, and puts back both", async () => {
      const guard = (await guarded()).pushGuard!;
      // An installer writes over the folder's pre-push as a matter of course in config mode, while the config guard holds.
      writeFileSync(join(guard.folder, "pre-push"), "#!/bin/sh\nexit 0\n");
      expect(checkPushGuard(guard, "config")).toBe(false);
      expect(readFileSync(join(guard.folder, "pre-push"), "utf8")).toContain("Sail refused this push");
      rmSync(guard.hook);
      expect(checkPushGuard(guard, "folder")).toBe(false);
      expect(readFileSync(guard.hook, "utf8")).toContain("Sail refused this push");
      rmSync(guard.hook);
      expect(checkPushGuard(guard, "config")).toBe(true);
    });

    it("makes the folder again when it was deleted or swapped for a symlink, without writing through the link", async () => {
      const wt = await guarded();
      const guard = wt.pushGuard!;
      rmSync(guard.folder, { recursive: true });
      expect(checkPushGuard(guard)).toBe(true);
      expect(readFileSync(join(guard.folder, "pre-push"), "utf8")).toContain("Sail refused this push");
      expect(readFileSync(join(guard.folder, "pre-commit"), "utf8")).toContain("pre-commit");

      // `ln -s ../scripts/hooks`: the guard must not land in the project's own files.
      const elsewhere = join(repo.root, "scripts-hooks");
      mkdirSync(elsewhere);
      writeFileSync(join(elsewhere, "pre-push"), "#!/bin/sh\nexit 0\n");
      rmSync(guard.folder, { recursive: true });
      symlinkSync(elsewhere, guard.folder, "junction");
      expect(checkPushGuard(guard)).toBe(true);
      expect(lstatSync(guard.folder).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(elsewhere, "pre-push"), "utf8")).toBe("#!/bin/sh\nexit 0\n");
      expect(readFileSync(join(guard.folder, "pre-push"), "utf8")).toContain("Sail refused this push");
      expect(checkPushGuard(guard)).toBe(false);
    });

    for (const mode of ["folder", "config"] as const) {
      describe.skipIf(mode === "config" && !configHooksSupported)(`as a ${mode} hook`, () => {
        /** The guard's environment, as armPushGuard gives it in this mode. */
        const envOf = (wt: Worktree) =>
          mode === "config"
            ? configGuardEnv(wt.pushGuard!.hook, wt.pushGuard!.folder)
            : folderGuardEnv(wt.pushGuard!.folder);
        /** git as the agent runs it: with the guard in its environment. */
        const agentGit = (wt: Worktree, ...args: string[]) =>
          execFileSync("git", args, {
            cwd: wt.path,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: childEnvironment(envOf(wt)),
          }).trim();
        const push = (wt: Worktree, ...args: string[]) => {
          try {
            agentGit(wt, "push", "--quiet", "origin", ...args);
            return "pushed";
          } catch (error) {
            return String((error as { stderr?: unknown }).stderr ?? error);
          }
        };
        const commit = (wt: Worktree, file: string) => {
          writeFileSync(join(wt.path, file), `${file}\n`);
          agentGit(wt, "add", file);
          agentGit(wt, "commit", "--quiet", "-m", file);
        };
        /** A hook installer such as lefthook or husky, run by the agent: it writes where git says hooks live. */
        const installHooks = (wt: Worktree, log: string) => {
          const hooks = resolve(wt.path, agentGit(wt, "rev-parse", "--git-path", "hooks"));
          mkdirSync(hooks, { recursive: true });
          for (const name of ["pre-commit", "pre-push"]) {
            const path = join(hooks, name);
            if (existsSync(path)) renameSync(path, `${path}.old`);
            writeFileSync(path, `#!/bin/sh\necho ${name} >> ${JSON.stringify(log.replace(/\\/g, "/"))}\nexit 0\n`, {
              mode: 0o755,
            });
          }
          return hooks;
        };

        it("refuses force, delete and default-branch pushes, and allows the run's own branch", async () => {
          const wt = await guarded();
          commit(wt, "one.txt");
          expect(push(wt, "-u", wt.branch)).toBe("pushed");
          commit(wt, "two.txt");
          expect(push(wt, wt.branch)).toBe("pushed");

          expect(push(wt, "HEAD:main")).toContain("default branch (main)");
          expect(push(wt, "HEAD:refs/heads/main")).toContain("default branch (main)");
          expect(push(wt, ":feature")).toContain("it deletes refs/heads/feature");
          expect(push(wt, "--delete", "feature")).toContain("it deletes");
          agentGit(wt, "commit", "--quiet", "--amend", "-m", "rewritten");
          expect(push(wt, "--force", wt.branch)).toContain("force-push");
          expect(push(wt, `+HEAD:${wt.branch}`)).toContain("force-push");
        });

        it("refuses pushes to the branch the pull request goes into", async () => {
          git(repo.checkout, "push", "--quiet", "origin", "main:develop");
          const wt = await guarded(repo.checkout, "develop");
          commit(wt, "one.txt");
          expect(push(wt, "HEAD:develop")).toContain("the branch the pull request goes into (develop)");
          expect(push(wt, "HEAD:main")).toContain("default branch (main)");
          expect(push(wt, wt.branch)).toBe("pushed");
        });

        it("changes no config: the repository's and the worktree's stay as they were", async () => {
          const wt = await guarded();
          for (const key of ["core.hooksPath", "extensions.worktreeConfig", `hook.${GUARD_HOOK_NAME}.command`]) {
            expect(() => git(wt.path, "config", "--get", key)).toThrow("Command failed");
            expect(() => git(repo.checkout, "config", "--get", key)).toThrow("Command failed");
          }
        });

        it("guards a worktree of a bare repository, whose other worktrees keep working", async () => {
          const bare = join(repo.root, "bare.git");
          git(repo.root, "clone", "--quiet", "--bare", join(repo.root, "origin.git"), bare);
          const mine = join(repo.root, "mine");
          git(bare, "worktree", "add", "--quiet", mine, "feature");
          const wt = await guarded(mine);
          expect(git(mine, "status", "--short")).toBe("");
          expect(push(wt, ":feature")).toContain("it deletes");
        });

        it("guards a repository whose path has a space and a quote in it", async () => {
          const odd = join(repo.root, "my app's");
          git(repo.root, "clone", "--quiet", join(repo.root, "origin.git"), odd);
          const wt = await guarded(odd);
          commit(wt, "one.txt");
          expect(push(wt, "HEAD:main")).toContain("default branch (main)");
          expect(push(wt, wt.branch)).toBe("pushed");
        });

        it("still runs the repository's own hooks once, wherever its hooksPath points", async () => {
          const hooks = join(repo.root, "my-hooks");
          mkdirSync(hooks);
          const log = join(repo.root, "hooks.log").replace(/\\/g, "/");
          writeFileSync(join(hooks, "pre-commit"), `#!/bin/sh\necho pre-commit >> "${log}"\n`, { mode: 0o755 });
          writeFileSync(join(hooks, "pre-push"), `#!/bin/sh\necho pre-push >> "${log}"\nexit 0\n`, { mode: 0o755 });
          // A `~` path, as a global setup would write it: git expands it, and so must the guard.
          const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
          const tilde = relative(home, hooks).startsWith("..")
            ? hooks
            : `~/${relative(home, hooks).replace(/\\/g, "/")}`;
          git(repo.checkout, "config", "core.hooksPath", tilde);
          const wt = await guarded();
          commit(wt, "one.txt");
          expect(push(wt, wt.branch)).toBe("pushed");
          expect(readFileSync(log, "utf8").split("\n").filter(Boolean)).toEqual(["pre-commit", "pre-push"]);
          writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\necho 'repo hook says no' >&2\nexit 1\n", { mode: 0o755 });
          expect(push(wt, wt.branch)).toContain("repo hook says no");
        });

        it.runIf(mode === "config")(
          "can't be switched off or written over by the repository's config or a hook installer",
          async () => {
            const wt = await guarded();
            git(repo.checkout, "config", `hook.${GUARD_HOOK_NAME}.enabled`, "false");
            git(repo.checkout, "config", "hook.pre-push.enabled", "false");
            git(repo.checkout, "config", `hook.${GUARD_HOOK_NAME}.event`, "");
            const log = join(repo.root, "installed.log");
            // It writes into the folder guard, the hooks folder git names; the config guard, outside it, holds.
            expect(resolve(installHooks(wt, log))).toBe(resolve(wt.pushGuard!.folder));
            commit(wt, "one.txt");
            expect(push(wt, "HEAD:main")).toContain("default branch (main)");
            expect(push(wt, wt.branch)).toBe("pushed");
            // The installer's hooks run, once a push.
            expect(readFileSync(log, "utf8").split("\n").filter(Boolean)).toEqual([
              "pre-commit",
              "pre-push",
              "pre-push",
            ]);
            // The folder's pre-push is put back for an older git, without counting as a replaced guard.
            expect(checkPushGuard(wt.pushGuard!, "config")).toBe(false);
            expect(readFileSync(join(wt.pushGuard!.folder, "pre-push"), "utf8")).toContain("Sail refused this push");
          },
        );

        it.runIf(mode === "config")(
          "still refuses through the folder guard when the agent's git ignores the config hook",
          async () => {
            const wt = await guarded();
            // An older git first on the agent's shell PATH runs no `hook.*` command: stand in for it with a no-op one.
            const noop = join(repo.root, "noop-pre-push");
            writeFileSync(noop, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
            const env = childEnvironment(configGuardEnv(noop.replace(/\\/g, "/"), wt.pushGuard!.folder));
            writeFileSync(join(wt.path, "one.txt"), "one\n");
            git(wt.path, "add", "one.txt");
            git(wt.path, "commit", "--quiet", "-m", "one");
            let refused = "";
            try {
              execFileSync("git", ["push", "--quiet", "origin", "HEAD:main"], { cwd: wt.path, env, stdio: "pipe" });
            } catch (error) {
              refused = String((error as { stderr?: unknown }).stderr ?? error);
            }
            expect(refused).toContain("default branch (main)");
          },
        );

        it.runIf(mode === "folder")(
          "is put back after a hook installer writes over it; the installer's other hooks still run",
          async () => {
            const wt = await guarded();
            const log = join(repo.root, "installed.log");
            expect(resolve(installHooks(wt, log))).toBe(resolve(wt.pushGuard!.folder));
            commit(wt, "one.txt");
            // Written over, the folder guard lets anything through: checkPushGuard has to find it.
            expect(checkPushGuard(wt.pushGuard!)).toBe(true);
            expect(push(wt, "HEAD:main")).toContain("default branch (main)");
            expect(push(wt, wt.branch)).toBe("pushed");
            expect(readFileSync(log, "utf8").split("\n").filter(Boolean)).toEqual(["pre-commit"]);
          },
        );
      });
    }
  });

  it("tells whether a folder is inside another", () => {
    expect(isInside(join("a", "b"), "a")).toBe(true);
    expect(isInside("a", "a")).toBe(true);
    expect(isInside("ab", "a")).toBe(false);
    expect(isInside("a", join("a", "b"))).toBe(false);
    // A name that only starts with two dots is a folder inside like any other.
    expect(isInside(join("a", "..b"), "a")).toBe(true);
    expect(isInside(join("a", "..", "b"), "a")).toBe(false);
    expect(isInside(join("a", "..b", "c"), join("a", "..b"))).toBe(true);
  });

  it("names a folder the way the file system does, keeping the part that doesn't exist yet", () => {
    const real = realpathSync.native(repo.root);
    expect(canonicalPath(join(repo.root, "not", "yet"))).toBe(join(real, "not", "yet"));
    expect(canonicalPath(join(repo.root, "x", ".."))).toBe(real);
  });

  // Windows takes `..` off a path before the file system sees it, so only elsewhere does a link come first.
  it.skipIf(process.platform === "win32")("follows a link before the `..` after it, as the file system does", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "canonical-")));
    try {
      const notes = join(dir, "notes");
      mkdirSync(join(notes, "child"), { recursive: true });
      const alias = join(dir, "alias");
      symlinkSync(join(notes, "child"), alias);
      // Not `dir`, as reading the spelling alone would say: `alias/..` is the folder `notes`.
      expect(canonicalPath(`${alias}/..`)).toBe(notes);
      expect(folderKey(`${alias}/..`)).toBe(folderKey(notes));
      expect(folderKey(`${notes}/`)).toBe(folderKey(notes));
      expect(folderKey(`${alias}/../child`)).toBe(folderKey(join(notes, "child")));
      // A backslash is part of a name here, not a separator: `a\\b` is another folder than `a/b`.
      mkdirSync(join(dir, "a", "b"), { recursive: true });
      mkdirSync(join(dir, "a\\b"));
      expect(folderKey(join(dir, "a\\b"))).not.toBe(folderKey(join(dir, "a", "b")));
      expect(folderKey(join(dir, " a"))).not.toBe(folderKey(join(dir, "a")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("keys a Windows share whatever case it is typed in", () => {
    // A share that isn't there is kept as typed, as realpath leaves a share's server and name: this one answers at once.
    expect(folderKey("\\\\LocalHost\\No-Such-Share\\notes")).toBe(folderKey("\\\\localhost\\no-such-share\\Notes\\"));
  });
});
