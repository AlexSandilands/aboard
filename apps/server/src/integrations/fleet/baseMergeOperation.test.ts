import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BaseMergeCheckResult, PR_BASE_MERGE_CHECK_OPERATION, verifyFilePath } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitFixture, git } from "../../test/gitRepo.ts";
import {
  baseMergeCheckOperation,
  changedNamedFile,
  namedRepoPaths,
  verifyFileChange,
  type TreeEntry,
} from "./baseMergeOperation.ts";
import { readRepoVerifyFile } from "./checklistOperation.ts";
import { operationExec, type CheckHost } from "./operations.ts";

// `pr.baseMergeCheck` against real git: the machine's checkout (`reader`) only sees what was pushed, as a runner's does.
describe("pr.baseMergeCheck on the machine", { timeout: 60_000 }, () => {
  let repo: ReturnType<typeof createGitFixture>;
  let reader: string;
  /** Where the operation makes its worktree, so a test can see it gone. */
  let scratch: string;
  beforeEach(() => {
    repo = createGitFixture();
    reader = join(repo.root, "reader");
    git(repo.root, "clone", "--quiet", repo.origin, reader);
    scratch = join(repo.root, "scratch");
    mkdirSync(scratch);
  }, 30_000);
  afterEach(() => {
    remove = rmSync;
    warnings.length = 0;
    repo.cleanup();
  });

  const host: CheckHost = { loginPath: () => Promise.resolve(process.env.PATH ?? ""), platform: process.platform };
  let remove: typeof rmSync = rmSync;
  const warnings: string[] = [];
  const operation = () =>
    baseMergeCheckOperation({
      checks: host,
      tempDir: () => scratch,
      remove: (...args) => remove(...args),
      log: { warn: (message: string) => void warnings.push(message) },
    });

  const write = (cwd: string, file: string, text: string) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  const commit = (branch: string, file: string, text: string) => {
    git(repo.checkout, "checkout", "--quiet", branch);
    write(repo.checkout, file, text);
    git(repo.checkout, "add", "-A");
    git(repo.checkout, "commit", "--quiet", "-m", `edit ${file}`);
    git(repo.checkout, "push", "--quiet", "origin", branch);
    return git(repo.checkout, "rev-parse", "HEAD");
  };
  /**
   * Commits an entry as git holds it, whatever the disk can: two spellings of one path, which a Mac's or Windows' disk
   * can't hold side by side, or a link (mode 120000), which Windows checks out as a plain file.
   */
  const commitEntry = (branch: string, mode: string, file: string, text: string) => {
    git(repo.checkout, "checkout", "--quiet", branch);
    const blob = join(repo.root, "blob.tmp");
    writeFileSync(blob, text);
    const oid = git(repo.checkout, "hash-object", "-w", blob);
    git(repo.checkout, "update-index", "--add", "--cacheinfo", `${mode},${oid},${file}`);
    git(repo.checkout, "commit", "--quiet", "-m", `add ${file}`);
    git(repo.checkout, "reset", "--hard", "--quiet");
    git(repo.checkout, "push", "--quiet", "origin", branch);
    return git(repo.checkout, "rev-parse", "HEAD");
  };
  const verifyFile = (command: string[], timeoutMinutes = 1) => `${JSON.stringify({ command, timeoutMinutes })}\n`;
  /** Merges main into the feature branch and pushes it: the PR's new head. */
  const mergeMain = () => {
    git(repo.checkout, "checkout", "--quiet", "feature");
    git(repo.checkout, "merge", "--quiet", "--no-edit", "main");
    git(repo.checkout, "push", "--quiet", "origin", "feature");
    return git(repo.checkout, "rev-parse", "HEAD");
  };

  async function check(
    before: string,
    after: string,
    opts: {
      checks?: Array<{ id: string; program: string; args: string[] }>;
      deadlineMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<BaseMergeCheckResult> {
    const signal = opts.signal ?? new AbortController().signal;
    const raw = await operation().run({
      args: PR_BASE_MERGE_CHECK_OPERATION.args.parse({
        pr: { number: 7, headRef: "feature" },
        before,
        after,
        base: "main",
        checks: opts.checks ?? [],
      }),
      cwd: reader,
      signal,
      update: () => {},
      exec: operationExec(reader, signal, Date.now() + (opts.deadlineMs ?? 60_000)),
    });
    return BaseMergeCheckResult.parse(raw);
  }
  /** Nothing left of the check: no folder of its own, and git keeps no worktree of it. */
  const leftNothing = () => {
    expect(readdirSync(scratch)).toEqual([]);
    expect(git(reader, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  };
  const node = process.execPath;

  it("reads the verify file at the merged head, not on the checkout's branch, and runs it there", async () => {
    const reviewed = git(repo.checkout, "rev-parse", "feature");
    // It says where it ran rather than printing the path, whose random parts the output's redaction may take for a key.
    const where =
      "console.log(process.cwd().startsWith(process.argv[1]) ? 'verified in scratch' : 'verified elsewhere')";
    commit("main", verifyFilePath(), verifyFile([node, "-e", where, scratch]));
    const merged = mergeMain();
    // The machine's checkout sits on a branch of its own whose verify file would fail.
    git(reader, "checkout", "--quiet", "-b", "local");
    write(reader, verifyFilePath(), verifyFile([node, "-e", "process.exit(3)"]));

    const result = await check(reviewed, merged);
    expect(result.headMove).toMatchObject({ kind: "base_merge_clean", merges: [merged] });
    // The file came from the base branch: the PR leaves it as the base has it.
    expect(result.verifyChanged).toBe(false);
    expect(result.verify).toMatchObject({ declared: true, ok: true, exitCode: 0, timedOut: false });
    const tail = result.verify?.declared ? result.verify.tail : "";
    expect(tail).toContain("verified in scratch");
    leftNothing();
  });

  it("runs nothing when the PR changes the verify file: added, changed or removed, the step can't vouch for it", async () => {
    // Added: the base has none, and the PR's own makes the step pass.
    let reviewed = git(repo.checkout, "rev-parse", "feature");
    commit("feature", verifyFilePath(), verifyFile(["true"]));
    reviewed = git(repo.checkout, "rev-parse", "feature");
    commit("main", "other.txt", "other\n");
    let result = await check(reviewed, mergeMain());
    expect(result).toMatchObject({ headMove: { kind: "base_merge_clean" }, verifyChanged: true, verify: null });
    expect(readdirSync(scratch)).toEqual([]);

    // Changed: the base's step fails, and the PR swaps it for one that passes.
    commit("main", verifyFilePath(), verifyFile([node, "-e", "process.exit(1)"]));
    git(repo.checkout, "checkout", "--quiet", "feature");
    git(repo.checkout, "merge", "--quiet", "--no-edit", "-X", "ours", "main");
    git(repo.checkout, "push", "--quiet", "origin", "feature");
    reviewed = git(repo.checkout, "rev-parse", "feature");
    commit("main", "more.txt", "more\n");
    result = await check(reviewed, mergeMain());
    expect(result).toMatchObject({ headMove: { kind: "base_merge_clean" }, verifyChanged: true, verify: null });

    // Removed: the PR deletes the base's file.
    git(repo.checkout, "checkout", "--quiet", "feature");
    git(repo.checkout, "rm", "--quiet", verifyFilePath());
    git(repo.checkout, "commit", "--quiet", "-m", "drop the verify step");
    git(repo.checkout, "push", "--quiet", "origin", "feature");
    reviewed = git(repo.checkout, "rev-parse", "HEAD");
    commit("main", "last.txt", "last\n");
    result = await check(reviewed, mergeMain());
    expect(result).toMatchObject({ headMove: { kind: "base_merge_clean" }, verifyChanged: true, verify: null });
    leftNothing();
  });

  it("takes the verify file in any case for the verify file: a PR that adds one in another spelling changes the step", async () => {
    // Base has none; the PR adds one a Mac or Windows would read as the verify file, whose step passes.
    const variant = verifyFilePath().toUpperCase();
    commit("feature", variant, verifyFile([node, "-e", "process.exit(0)"]));
    const reviewed = git(repo.checkout, "rev-parse", "feature");
    commit("main", "other.txt", "other\n");
    const result = await check(reviewed, mergeMain());
    expect(result).toMatchObject({ verifyChanged: true, verifyChangedFile: variant, checks: null, verify: null });
    expect(readdirSync(scratch)).toEqual([]);
  });

  // Those disks can't hold both spellings in one checkout, which the test commits from; git can, so Linux shows it.
  it.skipIf(process.platform === "win32" || process.platform === "darwin")(
    "counts a second spelling of the verify file beside the base's as changing the step",
    async () => {
      commit("main", verifyFilePath(), verifyFile([node, "-e", "process.exit(1)"]));
      mergeMain();
      const [folder, name] = verifyFilePath().split("/") as [string, string];
      const variant = `${folder}/${name.toUpperCase()}`;
      commitEntry("feature", "100644", variant, verifyFile([node, "-e", "process.exit(0)"]));
      const reviewed = git(repo.checkout, "rev-parse", "feature");
      commit("main", "other.txt", "other\n");
      const result = await check(reviewed, mergeMain());
      expect(result).toMatchObject({ verifyChanged: true, verifyChangedFile: variant, verify: null });
      leftNothing();
    },
  );

  it("runs a verify file the base branch spells in another case, read from git", async () => {
    const reviewed = git(repo.checkout, "rev-parse", "feature");
    const variant = verifyFilePath().toUpperCase();
    commit("main", variant, verifyFile([node, "-e", "console.log('ran the base step')"]));
    const result = await check(reviewed, mergeMain());
    expect(result).toMatchObject({ verifyChanged: false, verifyChangedFile: null });
    expect(result.verify).toMatchObject({ declared: true, ok: true });
    expect(result.verify?.declared && result.verify.tail).toContain("ran the base step");
    leftNothing();
  });

  it("refuses a verify file committed as a link, without reading what it points at", async () => {
    const reviewed = git(repo.checkout, "rev-parse", "feature");
    const secret = join(repo.root, "secret.json");
    writeFileSync(secret, verifyFile([node, "-e", "process.exit(0)"]));
    commitEntry("main", "120000", verifyFilePath(), secret);
    const result = await check(reviewed, mergeMain());
    expect(result.verify).toMatchObject({
      declared: true,
      ok: false,
      command: null,
      tail: `${verifyFilePath()} is a symbolic link; commit the file itself`,
    });
    leftNothing();
  });

  it("runs nothing when the PR changes a file the verify command names: the script it runs can't vouch for it", async () => {
    commit("main", "scripts/verify.mjs", "console.log('the real checks'); process.exit(1);\n");
    commit("main", verifyFilePath(), verifyFile([node, "./scripts/verify.mjs"]));
    mergeMain();
    // The PR's own changes leave the script alone: the base's step runs, and fails.
    let reviewed = git(repo.checkout, "rev-parse", "feature");
    commit("main", "other.txt", "other\n");
    let result = await check(reviewed, mergeMain());
    expect(result).toMatchObject({ verifyChanged: false, verify: { declared: true, ok: false, exitCode: 1 } });

    // It edits the script to pass.
    commit("feature", "scripts/verify.mjs", "process.exit(0);\n");
    reviewed = git(repo.checkout, "rev-parse", "feature");
    commit("main", "more.txt", "more\n");
    result = await check(reviewed, mergeMain());
    expect(result).toMatchObject({
      verifyChanged: true,
      verifyChangedFile: "scripts/verify.mjs",
      checks: null,
      verify: null,
    });
    leftNothing();
  });

  it("runs the command with no shell: its arguments reach it as written", async () => {
    const reviewed = git(repo.checkout, "rev-parse", "feature");
    const command = [node, "-e", "console.log(process.argv.slice(1).join('|'))", "$HOME", "a && b", "*", "`id`"];
    commit("main", verifyFilePath(), verifyFile(command));
    const result = await check(reviewed, mergeMain());
    expect(result.verify).toMatchObject({ declared: true, ok: true, command });
    expect(result.verify?.declared && result.verify.tail).toContain("$HOME|a && b|*|`id`");
  });

  it("says when the repository declares no verify step, and runs the checklist at the merged head", async () => {
    const reviewed = git(repo.checkout, "rev-parse", "feature");
    commit("main", "other.txt", "other\n");
    const result = await check(reviewed, mergeMain(), {
      checks: [{ id: "c1", program: "git", args: ["--version"] }],
    });
    expect(result.verify).toEqual({ declared: false });
    expect(result.checks).toMatchObject([{ id: "c1", found: true, exitCode: 0 }]);
    expect(result.checks![0]!.stdout).toContain("git version");
    leftNothing();
  });

  it("counts an invalid verify file as a failed verify step, with the reason", async () => {
    const reviewed = git(repo.checkout, "rev-parse", "feature");
    commit("main", verifyFilePath(), `{"comand": ["make"]}\n`);
    const result = await check(reviewed, mergeMain());
    expect(result.verify).toMatchObject({ declared: true, ok: false, command: null });
    expect(result.verify?.declared && result.verify.tail).toContain(verifyFilePath());
    leftNothing();
  });

  it("removes the worktree after a verify step that fails", async () => {
    const reviewed = git(repo.checkout, "rev-parse", "feature");
    commit("main", verifyFilePath(), verifyFile([node, "-e", "console.error('2 tests failed'); process.exit(1)"]));
    const result = await check(reviewed, mergeMain());
    expect(result.verify).toMatchObject({ declared: true, ok: false, exitCode: 1, timedOut: false });
    expect(result.verify?.declared && result.verify.tail).toContain("2 tests failed");
    leftNothing();
  });

  it("stops a verify step at its time and removes the worktree", async () => {
    const reviewed = git(repo.checkout, "rev-parse", "feature");
    commit("main", verifyFilePath(), verifyFile([node, "-e", "setTimeout(() => {}, 60000)"]));
    const merged = mergeMain();
    // The job's own end comes first here: the step is stopped there, as at its own timeout.
    const result = await check(reviewed, merged, { deadlineMs: 4_000 });
    expect(result.verify).toMatchObject({ declared: true, ok: false, exitCode: null, timedOut: true });
    leftNothing();
  });

  it("removes the worktree when the job is cancelled mid-step", async () => {
    const reviewed = git(repo.checkout, "rev-parse", "feature");
    commit("main", verifyFilePath(), verifyFile([node, "-e", "setTimeout(() => {}, 60000)"]));
    const merged = mergeMain();
    const cancel = new AbortController();
    const going = check(reviewed, merged, { signal: cancel.signal });
    // Once the step is running in the worktree.
    while (readdirSync(scratch).length === 0) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 1_000));
    cancel.abort();
    await expect(going).rejects.toThrow(/abort/i);
    leftNothing();
  });

  it("keeps a finished check's answer when its folder won't go, and still prunes the worktree", async () => {
    const reviewed = git(repo.checkout, "rev-parse", "feature");
    commit("main", verifyFilePath(), verifyFile([node, "-e", "console.log('ok')"]));
    const merged = mergeMain();
    // As on Windows, when a daemon the step started still holds files: it goes in the end, but rmSync gave up.
    remove = (path, options) => {
      rmSync(path, options);
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    };
    const result = await check(reviewed, merged);
    expect(result.verify).toMatchObject({ declared: true, ok: true });
    expect(warnings.at(-1)).toContain("EBUSY");
    leftNothing();
  });

  it("checks out nothing for a move that isn't a clean base merge", async () => {
    const reviewed = git(repo.checkout, "rev-parse", "feature");
    const own = commit("feature", "feature.txt", "more\n");
    const result = await check(reviewed, own);
    expect(result).toMatchObject({ headMove: { kind: "changed" }, checks: null, verify: null });
    expect(readdirSync(scratch)).toEqual([]);
  });

  // Windows checks a link out as a plain file unless the user has turned links on, so this is about the others.
  it.skipIf(process.platform === "win32")("never reads a verify file through a link, nor quotes what it read", () => {
    const tree = join(repo.root, "linked");
    const secret = join(repo.root, "secret.txt");
    writeFileSync(secret, "ghp_abcdefghijklmnopqrstuvwxyz\n");
    mkdirSync(join(tree, dirname(verifyFilePath())), { recursive: true });
    symlinkSync(secret, join(tree, verifyFilePath()));
    const found = readRepoVerifyFile(tree);
    expect(found).toMatchObject({ step: null, error: expect.stringContaining("is a symbolic link") });
    expect(JSON.stringify(found)).not.toContain("ghp_");

    // Nor through a linked folder.
    const other = join(repo.root, "other");
    mkdirSync(join(other, dirname(verifyFilePath())), { recursive: true });
    writeFileSync(join(other, verifyFilePath()), "ghp_abcdefghijklmnopqrstuvwxyz\n");
    const viaFolder = join(repo.root, "via-folder");
    mkdirSync(viaFolder);
    symlinkSync(join(other, dirname(verifyFilePath())), join(viaFolder, dirname(verifyFilePath())));
    expect(readRepoVerifyFile(viaFolder)).toMatchObject({ error: expect.stringContaining("is a symbolic link") });

    // A file that isn't JSON says so without quoting it.
    writeFileSync(join(other, verifyFilePath()), "ghp_abcdefghijklmnopqrstuvwxyz\n");
    const plain = readRepoVerifyFile(other);
    expect(plain?.error).toBe(`${verifyFilePath()} isn't JSON`);
  });
});

describe("what counts as the PR changing the verify step", () => {
  const entry = (path: string, oid = "a".repeat(40), mode = "100644"): TreeEntry => ({
    mode,
    type: mode === "040000" ? "tree" : "blob",
    oid,
    size: 10,
    path,
  });
  const path = verifyFilePath();
  const variant = path.toUpperCase();

  it("compares every spelling of the verify file, its mode and its content", () => {
    expect(verifyFileChange([], [])).toBeNull();
    expect(verifyFileChange([entry(path)], [entry(path)])).toBeNull();
    expect(verifyFileChange([entry(variant)], [entry(variant)])).toBeNull();
    expect(verifyFileChange([], [entry(variant)])).toBe(variant);
    expect(verifyFileChange([entry(path)], [])).toBe(path);
    expect(verifyFileChange([entry(path)], [entry(path, "b".repeat(40))])).toBe(path);
    expect(verifyFileChange([entry(path)], [entry(path, "a".repeat(40), "100755")])).toBe(path);
    // Renamed by case alone: the disk reads the same name, but git holds another file.
    expect(verifyFileChange([entry(path)], [entry(variant)])).toBe(variant);
    // Two spellings at the head, even both the base's: which a disk checks out isn't the base's choice.
    expect(verifyFileChange([entry(path)], [entry(path), entry(variant)])).toBe(variant);
    expect(verifyFileChange([entry(path), entry(variant)], [entry(path), entry(variant)])).toBe(path);
  });

  it("reads the program and each argument as a path from the repository's root", () => {
    expect(
      namedRepoPaths([
        "node",
        "./scripts/../scripts/verify.mjs",
        "tools\\ci.ps1",
        "dir/",
        "/usr/bin/env",
        "C:\\tools\\x.exe",
        "../outside.sh",
        ".",
      ]),
    ).toEqual(["node", "scripts/verify.mjs", "tools/ci.ps1", "dir"]);
  });

  it("finds a named file among the PR's changes ignoring case, as git spells it", () => {
    const named = namedRepoPaths(["sh", "./Scripts/Verify.sh"]);
    expect(changedNamedFile(named, ["src/a.ts", "scripts/verify.sh"])).toBe("scripts/verify.sh");
    expect(changedNamedFile(named, ["src/a.ts", "scripts/verify.sh.bak"])).toBeNull();
    expect(changedNamedFile(named, [])).toBeNull();
  });
});
