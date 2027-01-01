import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { childEnvironment } from "../../integrations/childEnv.ts";
import { createLoginDetector, type LoginProbes } from "./logins.ts";

describe("a dry-run push in a real repository", () => {
  it("gets through to a local origin, asks nobody for a password and runs no pre-push hook", async () => {
    const root = mkdtempSync(join(tmpdir(), `${BRAND.id}-push-real-`));
    try {
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
          cwd,
          env: childEnvironment(),
          stdio: "pipe",
        });
      const origin = join(root, "origin.git");
      const repo = join(root, "repo");
      mkdirSync(origin);
      mkdirSync(repo);
      git(origin, "init", "--quiet", "--bare");
      git(repo, "init", "--quiet");
      writeFileSync(join(repo, "a.txt"), "a\n");
      git(repo, "add", "a.txt");
      git(repo, "commit", "--quiet", "-m", "a");
      git(repo, "remote", "add", "origin", origin);
      const marker = join(root, "hook-ran");
      writeFileSync(join(repo, ".git", "hooks", "pre-push"), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
      const pushedIn: Array<Record<string, string> | undefined> = [];
      const run: LoginProbes["run"] = (exe, args, timeout, env) =>
        new Promise((resolve) => {
          if (args.includes("push")) pushedIn.push(env);
          execFile(exe, args, { timeout, env }, (error, stdout, stderr) =>
            resolve({ code: error ? 1 : 0, stdout, stderr }),
          );
        });
      const env = { ...process.env, GIT_SSH_COMMAND: "ssh -i ~/.ssh/work" };
      const detector = createLoginDetector(
        { env, run },
        { pushTargets: () => [{ projectId: "p1", title: "repo", dir: repo }] },
      );
      detector.pushes();
      await vi.waitFor(() => expect(detector.pushes()?.[0]?.state).toBe("ok"), { timeout: 20_000 });
      expect(existsSync(marker)).toBe(false);
      expect(pushedIn).toHaveLength(1);
      expect(pushedIn[0]).toMatchObject({
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "true",
        SSH_ASKPASS_REQUIRE: "never",
        GCM_INTERACTIVE: "never",
        // The user's own ssh command keeps its key; the options go after it.
        GIT_SSH_COMMAND: "ssh -i ~/.ssh/work -o BatchMode=yes -o ConnectTimeout=10",
      });
      // Nothing was pushed: a dry run sends nothing.
      expect(execFileSync("git", ["branch", "--list"], { cwd: origin, encoding: "utf8" }).trim()).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
