import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BRAND } from "@repo/contracts";
import type { RunGit } from "../integrations/backup.ts";
import { childEnvironment } from "../integrations/childEnv.ts";

// A pre-push hook for the worktrees Autopilot's headless agents work in. Codex, the Copilot CLI and agy can't be given
// rules that refuse a force-push (Claude Code gets pushDenyRules), so git itself refuses it: every headless worktree
// gets a pre-push that refuses force, delete and default-branch pushes. The agent's process points git at it through
// GIT_CONFIG_PARAMETERS, so neither the repository's config nor the user's own git commands change. It is a guard
// rail, not a sandbox: `git push --no-verify` skips it, and the prompt says the same.
//
// Two ways to point git at it, picked at the start of each run (armPushGuard):
// - config: a config-based hook (`hook.<name>.command`, newer git). It lives outside the folder git reports as the
//   hooks folder, so a project's hook installer (lefthook, husky, pre-commit, ...) can't write over it. The folder
//   guard is set too, as a backstop for an older git the agent's own shell may find first, which ignores `hook.*`.
// - folder: the older way, `core.hooksPath` set to a folder of our own. An installer the agent runs then writes into
//   that folder, so its pre-push is checked against the hash it was written with, and restored, at the start and end
//   of the run (checkPushGuard).
// See docs/features/autopilot.md#the-push-guard.

/** The client hooks git runs, each passed on to the repository's own so its checks (lint, commit messages) still run. */
const CLIENT_HOOKS = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-auto-gc",
  "post-rewrite",
  "reference-transaction",
  "post-index-change",
  "sendemail-validate",
  "push-to-checkout",
];

/** The guard's friendly name in `hook.<name>.*`. Never a hook event's name, which git refuses. */
export const GUARD_HOOK_NAME = `${BRAND.id.replace(/[^a-z0-9-]/g, "")}guard`;

/** What a run whose guard was replaced is flagged with. */
export const GUARD_REPLACED_NOTE =
  "The project's hook installer replaced Autopilot's push guard during this run; restored. Check that the run didn't push to the default branch or force-push.";

/** What a run is flagged with when its guard was changed and couldn't be put back. */
export const guardLostNote = (why: string) =>
  `Autopilot's push guard was changed during this run and couldn't be put back (${why}). Check that the run didn't push to the default branch or force-push.`;

/** Single-quoted for sh. */
const shQuote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;

/** Runs the repository's own hook of the same name, when it has one. `stdin` names a file to feed it. */
const passOn = (original: string, name: string, stdin?: string) =>
  `hook=${shQuote(`${original}/${name}`)}
if [ -x "$hook" ]; then
  "$hook" "$@"${stdin ? ` < "${stdin}"` : ""}
  exit $?
fi
exit 0
`;

/**
 * The pre-push hook. git feeds it one line per ref: `<local ref> <local sha> <remote ref> <remote sha>`. A local sha of
 * zeros deletes the remote ref; a remote sha that isn't an ancestor of the local one is a force-push (one git doesn't
 * know can't be told apart, so it is refused too: fetch first). With `original` (the folder guard, which takes the
 * hooks folder's place) it then runs the repository's own pre-push; the config guard doesn't, as git runs that itself.
 */
export function prePushScript(defaultBranch: string | null, original: string | null): string {
  const refuse = (why: string) => `echo "Autopilot refused this push: ${why}" >&2; exit 1`;
  return `#!/bin/sh
# Installed by Autopilot: refuses force, delete and default-branch pushes from this worktree.
input=$(mktemp)
trap 'rm -f "$input"' EXIT
cat > "$input"
while read -r local_ref local_sha remote_ref remote_sha; do
  [ -z "$remote_ref" ] && continue
  case "$local_sha" in *[!0]*) ;; *) ${refuse("it deletes $remote_ref")} ;; esac
${
  defaultBranch
    ? `  if [ "$remote_ref" = ${shQuote(`refs/heads/${defaultBranch}`)} ]; then ${refuse(`it pushes to the default branch (${defaultBranch.replace(/["$`\\]/g, "")})`)}; fi\n`
    : ""
}  case "$remote_sha" in *[!0]*)
    if ! git cat-file -e "$remote_sha^{commit}" 2>/dev/null; then ${refuse("$remote_ref has commits this worktree hasn't fetched, so it may be a force-push")}; fi
    if ! git merge-base --is-ancestor "$remote_sha" "$local_sha"; then ${refuse("it rewrites $remote_ref (a force-push)")}; fi
    ;;
  esac
done < "$input"
${original === null ? "exit 0\n" : passOn(original, "pre-push", "$input")}`;
}

/** A file the guard relies on, with what it was written with. */
interface GuardFile {
  /** Which guard it is: the folder guard's pre-push or the config guard's. */
  kind: GuardMode;
  path: string;
  content: string;
  sha256: string;
}

/** A worktree's push guard, from installPushGuard. */
export interface PushGuard {
  /** The worktree, where the probe runs git. */
  worktree: string;
  /** The config guard's pre-push: `<git dir>/<brand>-guard/pre-push`, outside any hooks folder. */
  hook: string;
  /** The folder guard: `<git dir>/autopilot-hooks`, for `core.hooksPath`. */
  folder: string;
  /** The two pre-pushes, checked and restored by checkPushGuard. */
  files: GuardFile[];
  /** The folder guard's other hooks, written back only when its folder had to be made again. */
  shims: Array<{ path: string; content: string }>;
}

const sha256 = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");

/** Replaces whatever is at `path` with an executable hook; a symlink is removed, never written through. */
const writeHook = (path: string, content: string) => {
  rmSync(path, { force: true });
  writeFileSync(path, content);
  chmodSync(path, 0o755);
};

/** Whether `dir` is still a folder of its own: not gone, not a file, not a symlink to somewhere else. */
const isOwnFolder = (dir: string) => {
  try {
    const stat = lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * Writes both guards inside the worktree's git dir, so `git worktree remove` takes them along: the config guard's
 * pre-push, and the folder guard (a guarding pre-push and, for every other hook, one that runs the repository's own,
 * where git would look for them: `core.hooksPath`, `~` expanded, else the common dir's hooks). Which one the agent's
 * git uses is decided at the start of each run (armPushGuard).
 */
export async function installPushGuard(
  runGit: RunGit,
  worktree: string,
  defaultBranch: string | null,
): Promise<PushGuard> {
  const run = async (args: string[]) => {
    const result = await runGit(args, worktree);
    if (result.code !== 0) {
      throw new Error(
        `Couldn't guard the worktree's pushes: ${(result.stderr || result.stdout).trim() || "git failed"}`,
      );
    }
    return result.stdout.trim();
  };
  const gitDir = resolve(worktree, await run(["rev-parse", "--git-dir"]));
  // Relative to the worktree's top, where git runs hooks; `--path-format=absolute` would need git 2.31.
  const original = resolve(worktree, await run(["rev-parse", "--git-path", "hooks"])).replace(/\\/g, "/");
  const folder = join(gitDir, "autopilot-hooks");
  const guardDir = join(gitDir, `${BRAND.id}-guard`);
  mkdirSync(folder, { recursive: true });
  mkdirSync(guardDir, { recursive: true });
  const shims = CLIENT_HOOKS.filter((name) => name !== "pre-push").map((name) => ({
    path: join(folder, name),
    content: `#!/bin/sh\n${passOn(original, name)}`,
  }));
  const files: GuardFile[] = [
    { kind: "folder" as const, path: join(folder, "pre-push"), content: prePushScript(defaultBranch, original) },
    { kind: "config" as const, path: join(guardDir, "pre-push"), content: prePushScript(defaultBranch, null) },
  ].map((f) => ({ ...f, sha256: sha256(f.content) }));
  for (const file of [...shims, ...files]) writeHook(file.path, file.content);
  const slashes = (path: string) => path.replace(/\\/g, "/");
  return { worktree, hook: slashes(files[1]!.path), folder: slashes(folder), files, shims };
}

/**
 * Whether the guard is still what installPushGuard wrote: each pre-push by its hash, and each one's folder a folder of
 * its own (a setup script may delete the folder git names as the hooks folder, or swap in a symlink). Anything else is
 * written back: a folder made again, with the folder guard's other hooks, and a pre-push rewritten. Returns true when
 * the guard `mode` relies on had to be put back; throws when it couldn't be. In config mode a hook installer writes
 * over the folder guard's pre-push as a matter of course (the folder is where git says hooks live), while the config
 * guard holds; that is put back without counting.
 */
export function checkPushGuard(guard: PushGuard, mode: GuardMode = "folder"): boolean {
  let replaced = false;
  for (const file of guard.files) {
    const dir = dirname(file.path);
    let changed = false;
    if (!isOwnFolder(dir)) {
      changed = true;
      rmSync(dir, { force: true });
      mkdirSync(dir, { recursive: true });
      for (const shim of guard.shims) if (dirname(shim.path) === dir) writeHook(shim.path, shim.content);
    }
    let now: string | null;
    try {
      now = lstatSync(file.path).isSymbolicLink() ? null : sha256(readFileSync(file.path));
    } catch {
      now = null;
    }
    if (now !== file.sha256) {
      changed = true;
      writeHook(file.path, file.content);
    }
    if (changed && file.kind === mode) replaced = true;
  }
  return replaced;
}

/** One `'key=value'` entry the way `git -c` passes it on, the form every git reads (`'key'='value'` needs 2.31). */
const configParameter = (key: string, value: string) => `'${`${key}=${value}`.replace(/'/g, `'\\''`)}'`;

/**
 * The folder guard's environment: `core.hooksPath` in GIT_CONFIG_PARAMETERS (how `git -c` passes config on), so every
 * git the agent starts gets it and nothing is written to any config. Not `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`: a
 * shell that drops variables with `KEY` in their name (Codex 0.166.0 kept them, in a read-only run) would leave git
 * failing outright on a counted key that is missing. The server's own GIT_CONFIG_PARAMETERS isn't chained in, here or
 * in configGuardEnv: an agent doesn't inherit it (childEnvironment), so only the guard's reaches it.
 */
export function folderGuardEnv(folder: string): { GIT_CONFIG_PARAMETERS: string } {
  return { GIT_CONFIG_PARAMETERS: configParameter("core.hooksPath", folder) };
}

/**
 * The config guard's environment: the guard as a config-based pre-push hook, switched on by name and for the event, so
 * a repository's `hook.<name>.enabled=false` or `hook.pre-push.enabled=false` can't turn it off (command-line config
 * is read last, and the last value wins). The command goes through sh, so the path is quoted. It is only used once the
 * probe has seen git list the guard (armPushGuard), but the agent's shell may find another git first (a login shell
 * that puts /usr/bin ahead of Homebrew, a version manager), and a git without config-based hooks ignores `hook.*`. So
 * `core.hooksPath` points at the folder guard as well: such a git runs that, and a newer one runs both (the folder's
 * pre-push then passes on to the repository's own, which so runs once).
 */
export function configGuardEnv(hook: string, folder: string): { GIT_CONFIG_PARAMETERS: string } {
  const own = [
    configParameter("core.hooksPath", folder),
    configParameter(`hook.${GUARD_HOOK_NAME}.event`, "pre-push"),
    configParameter(`hook.${GUARD_HOOK_NAME}.command`, shQuote(hook)),
    configParameter(`hook.${GUARD_HOOK_NAME}.enabled`, "true"),
    configParameter("hook.pre-push.enabled", "true"),
  ].join(" ");
  return { GIT_CONFIG_PARAMETERS: own };
}

/** Runs `git hook list pre-push` in `cwd` with `env`; null when git couldn't be run at all. */
export type ProbeHooks = (cwd: string, env: NodeJS.ProcessEnv) => Promise<{ code: number; stdout: string } | null>;

/** The `git` on the agent's PATH, with the agent's environment, as the agent will start it. */
export const probeHooksWithGit: ProbeHooks = (cwd, env) =>
  new Promise((done) => {
    execFile(
      "git",
      ["hook", "list", "pre-push"],
      { cwd, env, timeout: 15_000, windowsHide: true, encoding: "utf8" },
      (error, stdout) => {
        if (!error) return done({ code: 0, stdout });
        done(typeof error.code === "number" ? { code: error.code, stdout } : null);
      },
    );
  });

export type GuardMode = "config" | "folder";

/**
 * At the start of a run: picks how the agent's git is pointed at the guard, then checks it (checkPushGuard). The
 * config guard only when git, run with the environment the agent gets (childEnvironment), lists it for pre-push; anything else (an older
 * git, no `git hook list`, an error, a git that couldn't be run) falls back to the folder guard, never to no guard.
 * Probed every run, not cached: the agent's git can change between runs.
 */
export async function armPushGuard(
  guard: PushGuard,
  probe: ProbeHooks = probeHooksWithGit,
): Promise<{ mode: GuardMode; env: { GIT_CONFIG_PARAMETERS: string }; replaced: boolean }> {
  const config = configGuardEnv(guard.hook, guard.folder);
  const listed = await probe(guard.worktree, childEnvironment(config)).catch(() => null);
  const mode: GuardMode =
    listed?.code === 0 && listed.stdout.split(/\r?\n/).some((line) => line.trim() === GUARD_HOOK_NAME)
      ? "config"
      : "folder";
  const replaced = checkPushGuard(guard, mode);
  return { mode, env: mode === "config" ? config : folderGuardEnv(guard.folder), replaced };
}
