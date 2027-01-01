import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { childEnvironment } from "../../integrations/childEnv.ts";
import { type FolderLooks } from "./folderLooks.ts";
import { createLoginDetector, type ProbeResult } from "./logins.ts";

const ok: ProbeResult = { code: 0, stdout: "", stderr: "" };
const failed: ProbeResult = { code: 1, stdout: "", stderr: "" };

describe("pushing from each project's checkout", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  /** A folder that passes for a checkout: it has a `.git`. */
  const checkout = () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-push-`));
    mkdirSync(join(dir, ".git"));
    dirs.push(dir);
    return dir;
  };

  /** A runner whose git answers `push` with `push` and `get-url` with `url`; gh logged in or not. */
  function runner(opts: {
    url: string;
    push: ProbeResult | (() => Promise<ProbeResult>);
    gh?: boolean | "missing";
    dir?: string;
    unborn?: boolean;
    looks?: FolderLooks;
  }) {
    let clock = 0;
    const runs: Array<{ args: string[]; env: Record<string, string> | undefined }> = [];
    const dir = opts.dir ?? checkout();
    const detector = createLoginDetector(
      {
        env: { PATH: "/usr/bin", GIT_SSH_COMMAND: "ssh -i ~/.ssh/work" },
        find: (command) =>
          command === "git" || (command === "gh" && opts.gh !== "missing") ? `/usr/bin/${command}` : null,
        run: (exe, args, _timeout, env) => {
          runs.push({ args, env });
          if (exe.endsWith("gh")) return Promise.resolve(opts.gh === false ? failed : ok);
          if (args.includes("get-url")) return Promise.resolve({ code: 0, stdout: `${opts.url}\n`, stderr: "" });
          if (args.includes("rev-parse")) return Promise.resolve(opts.unborn ? failed : ok);
          if (args.includes("push")) return typeof opts.push === "function" ? opts.push() : Promise.resolve(opts.push);
          return Promise.resolve(failed);
        },
      },
      {
        now: () => clock,
        machineName: () => "engine",
        pushTargets: () => [{ projectId: "p1", title: "aboard", dir }],
        looks: opts.looks,
      },
    );
    /** Asks, then lets the background check finish, and asks again. */
    const settle = async () => {
      detector.pushes();
      await vi.waitFor(() => expect(detector.pushes()?.[0]?.state).not.toBe("unknown"));
      return detector.pushes()![0]!;
    };
    return { detector, runs, settle, tick: (ms: number) => (clock += ms) };
  }

  it("dry-runs a push of HEAD to a branch nobody has, skipping hooks, with every prompt off", async () => {
    const { runs, settle } = runner({ url: "https://github.com/acme/aboard.git", push: ok });
    await settle();
    const push = runs.find((r) => r.args.includes("push"))!;
    expect(push.args.slice(2)).toEqual([
      "push",
      "--dry-run",
      "--no-verify",
      "origin",
      `HEAD:refs/heads/${BRAND.id}-push-probe`,
    ]);
    expect(push.env).toMatchObject({
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "true",
      SSH_ASKPASS_REQUIRE: "never",
      GCM_INTERACTIVE: "never",
      // The user's own ssh command keeps its key; the options go after it.
      GIT_SSH_COMMAND: "ssh -i ~/.ssh/work -o BatchMode=yes -o ConnectTimeout=10",
    });
    expect(push.env?.GIT_ALLOW_PROTOCOL).not.toContain("ext");
  });
});

describe("a dry-run push in a real repository", () => {
  it("gets through to a local origin without running the pre-push hook", async () => {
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
      const detector = createLoginDetector({}, { pushTargets: () => [{ projectId: "p1", title: "repo", dir: repo }] });
      detector.pushes();
      await vi.waitFor(() => expect(detector.pushes()?.[0]?.state).toBe("ok"), { timeout: 20_000 });
      expect(existsSync(marker)).toBe(false);
      // Nothing was pushed: a dry run sends nothing.
      expect(execFileSync("git", ["branch", "--list"], { cwd: origin, encoding: "utf8" }).trim()).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
