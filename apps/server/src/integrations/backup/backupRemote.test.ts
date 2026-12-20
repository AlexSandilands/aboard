import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { testEnv } from "../../test/gitEnv.ts";
import { PROCESS_TEST_TIMEOUT } from "../../test/timeouts.ts";
import { defaultRunGit } from "./backup.ts";
import { readRemoteContent, remoteFailure } from "./backupRemote.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const check = (remote: string) =>
  readRemoteContent(remote, { runGit: defaultRunGit, instanceId: "11111111-1111-4111-8111-111111111111" });

describe("checking a remote", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe", env: testEnv() });

  /** A bare repo, filled from a work tree holding `files` (none leaves it empty). */
  function remote(files: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), `${BRAND.id}-setup-`));
    dirs.push(root);
    const bare = join(root, "remote.git");
    mkdirSync(bare);
    git(bare, "init", "--quiet", "--bare");
    // The branch filled below, so a clone checks it out.
    git(bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
    if (Object.keys(files).length === 0) return bare;
    const work = join(root, "work");
    mkdirSync(work);
    git(work, "init", "--quiet");
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(join(work, path, ".."), { recursive: true });
      writeFileSync(join(work, path), contents);
    }
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "-m", "init");
    git(work, "push", "--quiet", bare, "HEAD:refs/heads/trunk");
    return bare;
  }

  it(
    "reads an empty repo, a backup repo's machines, and someone else's repo",
    async () => {
      expect(await check(remote({}))).toEqual({
        status: "reachable",
        message: null,
        content: "empty",
        machines: [],
      });
      expect((await check(remote({ "README.md": "# hi\n" }))).content).toBe("empty");
      expect((await check(remote({ "src/index.ts": "" }))).content).toBe("other");

      const manifest = (instanceId: string, machineName: string) =>
        JSON.stringify({ app: BRAND.id, instanceId, machineName });
      const backup = remote({
        "backup.json": JSON.stringify({ app: BRAND.id, repoFormat: 1 }),
        "desktop/manifest.json": manifest("22222222-2222-4222-8222-222222222222", "desktop"),
        "laptop/manifest.json": manifest("11111111-1111-4111-8111-111111111111", "laptop"),
      });
      expect(await check(backup)).toEqual({
        status: "reachable",
        message: null,
        content: "backup",
        machines: [
          {
            folder: "desktop",
            instanceId: "22222222-2222-4222-8222-222222222222",
            machineName: "desktop",
            current: false,
            lastCommitAt: null,
          },
          {
            folder: "laptop",
            instanceId: "11111111-1111-4111-8111-111111111111",
            machineName: "laptop",
            current: true,
            lastCommitAt: null,
          },
        ],
      });
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "says when the repo isn't there",
    async () => {
      const result = await check(join(tmpdir(), `${BRAND.id}-no-such-repo`, "x.git"));
      expect(result).toMatchObject({ status: "not_found", content: null, machines: [] });
      expect(result.message).toBeTruthy();
    },
    PROCESS_TEST_TIMEOUT,
  );

  it("sorts git's errors", () => {
    expect(remoteFailure("remote: Repository not found.\nfatal: repository '…' not found")).toBe("not_found");
    expect(remoteFailure("fatal: could not read Username for 'https://github.com': terminal prompts disabled")).toBe(
      "auth_failed",
    );
    expect(remoteFailure("git@github.com: Permission denied (publickey).")).toBe("auth_failed");
    expect(remoteFailure("fatal: unable to access '…': Could not resolve host: github.com")).toBe("error");
  });
});
