import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultRunGit } from "../integrations/backup.ts";
import { childEnvironment } from "../integrations/childEnv.ts";
import { createGitFixture, git } from "./gitRepo.ts";
import { PROCESS_TEST_TIMEOUT } from "./timeouts.ts";
import {
  armPushGuard,
  configGuardEnv,
  folderGuardEnv,
  GUARD_HOOK_NAME,
  installTaskLessGuard,
  probeHooksWithGit,
  type PushGuard,
} from "../autopilot/pushGuard.ts";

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

/**
 * The push guard's tests in one hook mode (autopilot/pushGuard.test.ts and pushGuard.config.test.ts). Every test pushes
 * through the guard with real git, seconds each on Windows, so each mode is its own file for two workers to run at once.
 */
export function describePushGuard(mode: "folder" | "config"): void {
  // Real git processes are slow on a loaded Windows machine.
  describe(`the push guard of a run with no task, as a ${mode} hook`, { timeout: PROCESS_TEST_TIMEOUT }, () => {
    let repo: ReturnType<typeof createGitFixture>;
    /** The runner's folder for the guard, outside the run's own. */
    let guardDir: string;
    /** The run's empty working folder. */
    let runDir: string;
    let guard: PushGuard;
    beforeEach(async () => {
      repo = createGitFixture();
      guardDir = join(repo.root, "guard");
      runDir = join(repo.root, "run");
      mkdirSync(guardDir);
      mkdirSync(runDir);
      guard = await installTaskLessGuard(defaultRunGit, guardDir);
    }, PROCESS_TEST_TIMEOUT);
    afterEach(() => repo.cleanup());

    // Mode-independent: it runs once, in the config file.
    it.runIf(mode === "config")(
      "is armed in the config mode where git lists it, probed in an empty repository of its own",
      async () => {
        expect(guard.worktree.startsWith(guardDir)).toBe(true);
        expect(guard.folder.startsWith(guardDir.replace(/\\/g, "/"))).toBe(true);
        const armed = await armPushGuard(guard, probeHooksWithGit);
        expect(armed.mode).toBe(configHooksSupported ? "config" : "folder");
        expect(armed.replaced).toBe(false);
      },
    );

    describe.skipIf(mode === "config" && !configHooksSupported)("pushing through it", () => {
      const env = () =>
        childEnvironment(mode === "config" ? configGuardEnv(guard.hook, guard.folder) : folderGuardEnv(guard.folder));
      /** git as the agent runs it: with the guard in its environment, from its own empty folder or a clone in it. */
      const agentGit = (cwd: string, ...args: string[]) =>
        execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: env() }).trim();
      const push = (cwd: string, ...args: string[]) => {
        try {
          agentGit(cwd, "push", "--quiet", ...args);
          return "pushed";
        } catch (error) {
          return String((error as { stderr?: unknown }).stderr ?? error);
        }
      };
      const commit = (cwd: string, file: string) => {
        writeFileSync(join(cwd, file), `${file}\n`);
        agentGit(cwd, "add", file);
        agentGit(cwd, "commit", "--quiet", "-m", file);
      };
      /** The agent clones the project into its empty folder, as a scheduled run does. */
      const clone = (from = repo.origin, name = "app") => {
        agentGit(runDir, "clone", "--quiet", from, name);
        return join(runDir, name);
      };

      it("refuses force, delete and default-branch pushes in a repository the run cloned itself", () => {
        const app = clone();
        agentGit(app, "checkout", "--quiet", "-b", "autopilot/digest");
        commit(app, "one.txt");
        expect(push(app, "-u", "origin", "autopilot/digest")).toBe("pushed");
        commit(app, "two.txt");
        expect(push(app, "origin", "autopilot/digest")).toBe("pushed");

        expect(push(app, "origin", "HEAD:main")).toContain("default branch (main)");
        expect(push(app, "origin", "HEAD:refs/heads/main")).toContain("default branch (main)");
        expect(push(app, "origin", ":feature")).toContain("it deletes refs/heads/feature");
        expect(push(app, "origin", "--delete", "feature")).toContain("it deletes");
        agentGit(app, "commit", "--quiet", "--amend", "-m", "rewritten");
        expect(push(app, "--force", "origin", "autopilot/digest")).toContain("force-push");
        expect(push(app, "origin", "+HEAD:autopilot/digest")).toContain("force-push");
        // Nothing got through.
        expect(git(repo.origin, "rev-parse", "main")).toBe(git(repo.checkout, "rev-parse", "origin/main"));
        expect(git(repo.origin, "branch", "--list", "feature")).toContain("feature");
      });

      it("asks the remote for its default branch when the clone doesn't know it, or the push names a URL", () => {
        const app = clone();
        agentGit(app, "remote", "set-head", "origin", "--delete");
        commit(app, "one.txt");
        expect(push(app, "origin", "HEAD:main")).toContain("default branch (main)");
        expect(push(app, repo.origin, "HEAD:main")).toContain("default branch (main)");
        expect(push(app, repo.origin, "HEAD:autopilot/url")).toBe("pushed");
      });

      it("reads the default branch right when a local branch shares the remote's name for it", () => {
        const app = clone();
        // `git symbolic-ref --short` turns ambiguous here (`remotes/origin/main`), so the guard reads the full ref.
        agentGit(app, "branch", "origin/main");
        commit(app, "one.txt");
        expect(push(app, "origin", "HEAD:main")).toContain("default branch (main)");
      });

      it("finds the default branch per repository, not the project's", () => {
        // Another repository whose default is `trunk`: main is an ordinary branch there.
        const other = join(repo.root, "other.git");
        git(repo.root, "init", "--quiet", "--bare", "--initial-branch=trunk", other);
        const seed = join(repo.root, "seed");
        git(repo.root, "clone", "--quiet", other, seed);
        writeFileSync(join(seed, "a.txt"), "a\n");
        git(seed, "add", "a.txt");
        git(seed, "commit", "--quiet", "-m", "a");
        git(seed, "push", "--quiet", "origin", "HEAD:trunk");
        const app = clone(other, "other");
        commit(app, "one.txt");
        expect(push(app, "origin", "HEAD:trunk")).toContain("default branch (trunk)");
        expect(push(app, "origin", "HEAD:main")).toBe("pushed");
      });

      it("refuses main and master when the remote can't say which branch is its default", () => {
        const empty = join(repo.root, "empty.git");
        git(repo.root, "init", "--quiet", "--bare", empty);
        const app = join(runDir, "new");
        agentGit(runDir, "init", "--quiet", "--initial-branch=main", "new");
        agentGit(app, "remote", "add", "origin", empty);
        commit(app, "one.txt");
        expect(push(app, "origin", "HEAD:main")).toContain("main and master are refused");
        expect(push(app, "origin", "HEAD:master")).toContain("main and master are refused");
        expect(push(app, "origin", "HEAD:autopilot/new")).toBe("pushed");
      });

      it("runs each repository's own hooks once, found when they run", () => {
        const log = join(repo.root, "hooks.log").replace(/\\/g, "/");
        const app = clone();
        // The clone's own hooks folder, as a project's hook installer would fill it.
        const own = join(app, ".git", "hooks");
        writeFileSync(join(own, "pre-commit"), `#!/bin/sh\necho pre-commit >> "${log}"\n`, { mode: 0o755 });
        writeFileSync(join(own, "pre-push"), `#!/bin/sh\necho pre-push >> "${log}"\nexit 0\n`, { mode: 0o755 });
        agentGit(app, "checkout", "--quiet", "-b", "autopilot/hooks");
        commit(app, "one.txt");
        expect(push(app, "origin", "autopilot/hooks")).toBe("pushed");
        expect(readFileSync(log, "utf8").split("\n").filter(Boolean)).toEqual(["pre-commit", "pre-push"]);
        // A repository whose hooksPath points elsewhere has those run instead, and a refusal there stops the push.
        const elsewhere = join(repo.root, "my-hooks");
        mkdirSync(elsewhere);
        writeFileSync(join(elsewhere, "pre-push"), "#!/bin/sh\necho 'repo hook says no' >&2\nexit 1\n", {
          mode: 0o755,
        });
        git(app, "config", "core.hooksPath", elsewhere);
        commit(app, "two.txt");
        expect(push(app, "origin", "autopilot/hooks")).toContain("repo hook says no");
      });

      it("passes on to nothing, rather than to itself, in a repository whose hooks folder is the guard's", () => {
        const app = clone();
        git(app, "config", "core.hooksPath", guard.folder);
        agentGit(app, "checkout", "--quiet", "-b", "autopilot/self");
        commit(app, "one.txt");
        expect(push(app, "origin", "autopilot/self")).toBe("pushed");
        expect(push(app, "origin", "HEAD:main")).toContain("default branch (main)");
      });

      it("changes no config in the repositories it guards", () => {
        const app = clone();
        commit(app, "one.txt");
        push(app, "origin", "HEAD:main");
        for (const key of ["core.hooksPath", `hook.${GUARD_HOOK_NAME}.command`]) {
          expect(() => git(app, "config", "--get", key)).toThrow("Command failed");
        }
      });
    });
  });
}
