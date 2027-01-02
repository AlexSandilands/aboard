import { existsSync, readdirSync, realpathSync, statSync, type Dirent } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { originAddressOf, repositoryUrl, type MachineCheckoutCheck } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { RunGit } from "../../integrations/backup/backup.ts";
import { configuredOrigin, remoteIdentity } from "../shared/repositoryOf.ts";
import { realPathOf, type FolderSeen } from "./folderLooks.ts";
import {
  didntOpen,
  folderGate,
  inTurn,
  macAsksAbout,
  NO_ANSWER,
  readFolder,
  type FolderGate,
  type ReadDir,
} from "./folderReads.ts";

// The folders a runner checks before one becomes a project's checkout there (ADR 0019,
// docs/features/fleet.md#projects-on-a-machine): what the user typed, a clone's destination, and the clones
// of a repository found under the home folder to suggest. Every answer is a sentence the board shows as it is.

export interface FolderRules {
  /** The home folder of the user the runner runs as: what `~` means. */
  home: string;
  /** The runner's own folders (its data dir, its worktrees): never a checkout, never inside one. */
  forbidden: readonly string[];
  runGit: RunGit;
  machineName: () => string;
  /** Opens a chosen folder before it is read; the runner's own unless a test sets it. */
  gate?: FolderGate;
  platform?: NodeJS.Platform;
}

/** `~` and `~/…` as the home folder; anything else as it is. */
export function expandHome(input: string, home: string): string {
  const typed = input.trim();
  if (typed === "~") return home;
  if (typed.startsWith("~/") || typed.startsWith("~\\")) return join(home, typed.slice(2));
  return typed;
}

/** A folder as the user reads it: under the home folder, as `~/…`. */
export function shortenHome(path: string, home: string): string {
  if (path === home) return "~";
  const rel = relative(home, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? `~/${rel.split(sep).join("/")}` : path;
}

/**
 * A folder with every symlink resolved, and on Windows its long name: git reports `C:/Users/runneradmin/…` where the
 * temp folder may read `C:\Users\RUNNER~1\…`, and only the native call expands that.
 */
const realPath = (path: string): string => realpathSync.native(path);

/** Whether two resolved paths name the same folder; Windows paths ignore case. */
const samePath = (a: string, b: string): boolean =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

type PathStyle = "posix" | "win32";
const STYLE: PathStyle = process.platform === "win32" ? "win32" : "posix";

/**
 * Whether resolved `folder` is `path` or holds it. A root (`/`, `C:\`, `\\server\share\`) ends in its separator
 * already, and holds every folder on it. Windows paths ignore case and take either slash.
 */
export function contains(folder: string, path: string, style: PathStyle = STYLE): boolean {
  const norm = (p: string) => (style === "win32" ? p.replaceAll("/", "\\").toLowerCase() : p);
  const separator = style === "win32" ? "\\" : "/";
  const [f, p] = [norm(folder), norm(path)];
  return p === f || p.startsWith(f.endsWith(separator) ? f : f + separator);
}

const within = (path: string, folder: string): boolean => contains(folder, path);

/**
 * Whether `folder` is a full path. On Windows that names its drive (`C:\`) or share (`\\server\share`): `\notes` and
 * `/notes` are relative to whichever drive the runner started on, and `C:notes` to that drive's current folder.
 */
export function isFullPath(folder: string, style: PathStyle = STYLE): boolean {
  if (style === "posix") return folder.startsWith("/");
  return /^[a-z]:[\\/]/i.test(folder) || /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/.test(folder);
}

/** A folder with its symlinks resolved, as far as it exists: a destination that doesn't yet keeps its last parts. */
function realOrNearest(path: string): string {
  let existing = path;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return path;
    rest.unshift(existing.slice(parent.length).replace(/^[/\\]+/, ""));
    existing = parent;
  }
  try {
    return join(realPath(existing), ...rest);
  } catch {
    return path;
  }
}

/** Why `path` is one of the runner's own folders, or holds one; null when it is neither. */
function forbiddenReason(path: string, rules: Pick<FolderRules, "home" | "forbidden">): string | null {
  for (const own of rules.forbidden) {
    const real = realOrNearest(own);
    if (within(path, real))
      return `That folder is the runner's own (${shortenHome(real, rules.home)}); choose one of yours`;
    if (within(real, path))
      return `That folder holds the runner's own data (${shortenHome(real, rules.home)}); choose the project's own folder`;
  }
  return null;
}

const refused = (error: string, path: string | null = null): MachineCheckoutCheck => ({
  ok: false,
  path,
  branch: null,
  error,
});

/**
 * Whether the folder the user typed can be `remote`'s checkout here: an absolute folder (after `~`, symlinks
 * resolved) outside the runner's own, the top of a main checkout (not a linked worktree or a folder inside one) whose
 * `origin` names the same repository. `folder` is what to record when it can.
 */
export async function checkCheckout(
  input: string,
  remote: string,
  rules: FolderRules,
): Promise<{ check: MachineCheckoutCheck; folder: string | null }> {
  const machine = rules.machineName();
  const typed = expandHome(input, rules.home);
  if (!isAbsolute(typed)) {
    return { check: refused("Type the folder's full path, starting with / or ~"), folder: null };
  }
  const shown = shortenHome(typed, rules.home);
  const waitsFor = await (rules.gate ?? folderGate)(typed);
  if (waitsFor !== null) {
    const why = didntOpen(typed, waitsFor, (path) => shortenHome(path, rules.home), rules.platform);
    return { check: refused(why), folder: null };
  }
  let folder: string;
  try {
    folder = realPath(typed);
  } catch {
    return { check: refused(`There's no folder ${shown} on ${machine}`), folder: null };
  }
  const display = shortenHome(folder, rules.home);
  if (!statSync(folder).isDirectory()) return { check: refused(`${display} is a file, not a folder`), folder: null };
  const own = forbiddenReason(folder, rules);
  if (own) return { check: refused(own, display), folder: null };

  const parsed = await rules.runGit(
    ["rev-parse", "--is-bare-repository", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
    folder,
  );
  if (parsed.code !== 0) return { check: refused(`${display} isn't a git repository`, display), folder: null };
  const [bare = "", top = "", gitDir = "", common = ""] = parsed.stdout.trim().split("\n");
  if (bare.trim() === "true") {
    return { check: refused(`${display} is a bare repository; choose a checkout with files`, display), folder: null };
  }
  const real = (path: string) => {
    try {
      return realPath(resolve(folder, path.trim()));
    } catch {
      return resolve(folder, path.trim());
    }
  };
  const commonDir = real(common);
  if (!samePath(real(gitDir), commonDir)) {
    const main = shortenHome(dirname(commonDir), rules.home);
    return {
      check: refused(`${display} is a worktree of ${main}; choose the main checkout, ${main}`, display),
      folder: null,
    };
  }
  const topLevel = real(top);
  if (!samePath(topLevel, folder)) {
    const root = shortenHome(topLevel, rules.home);
    return {
      check: refused(`${display} is inside the repository at ${root}; choose ${root} itself`, display),
      folder: null,
    };
  }

  const url = await configuredOrigin(folder, rules.runGit);
  if (!url)
    return { check: refused(`${display} has no \`origin\` remote to check against ${remote}`, display), folder: null };
  const found = remoteIdentity(url);
  // By address too: GitHub's SSH over the HTTPS port (`ssh.github.com`) is the repository the board calls `github.com`.
  // An origin that names no address is no repository's, whatever the other reads as.
  const address = originAddressOf(url);
  if (found !== remote && (address === null || address !== originAddressOf(repositoryUrl(remote)))) {
    const named = found ?? address;
    return {
      check: refused(
        named ? `${display} is a clone of ${named}, not ${remote}` : `${display}'s origin, ${url}, names no repository`,
        display,
      ),
      folder: null,
    };
  }
  const branch = await rules.runGit(["branch", "--show-current"], folder);
  return {
    check: {
      ok: true,
      path: display,
      branch: branch.code === 0 && branch.stdout.trim() ? branch.stdout.trim() : null,
      error: null,
    },
    folder,
  };
}

/**
 * Where a clone may go: an absolute folder (after `~`) that doesn't exist yet or is empty, outside the runner's own.
 * The folder is what to clone into when it can.
 */
export async function checkCloneTarget(
  input: string,
  rules: FolderRules,
): Promise<{ error: string | null; folder: string }> {
  const typed = expandHome(input, rules.home);
  if (!isAbsolute(typed)) return { error: "Type the folder's full path, starting with / or ~", folder: typed };
  const didnt = (path: string, waitsFor: string) =>
    didntOpen(path, waitsFor, (one) => shortenHome(one, rules.home), rules.platform);
  // Before anything looks for it synchronously: on a drive that doesn't answer, that alone would hold the runner.
  const typedWaits = await (rules.gate ?? folderGate)(resolve(typed));
  if (typedWaits !== null) return { error: didnt(resolve(typed), typedWaits), folder: typed };
  const folder = realOrNearest(resolve(typed));
  const shown = shortenHome(folder, rules.home);
  const own = forbiddenReason(folder, rules);
  if (own) return { error: own, folder };
  // Then the one it will be made in, when it isn't there.
  let opened = folder;
  while (!existsSync(opened) && dirname(opened) !== opened) opened = dirname(opened);
  const waitsFor = await (rules.gate ?? folderGate)(opened);
  if (waitsFor !== null) return { error: didnt(opened, waitsFor), folder };
  if (existsSync(folder)) {
    if (!statSync(folder).isDirectory()) return { error: `${shown} is a file`, folder };
    if (readdirSync(folder).length > 0) return { error: `${shown} isn't empty; choose a new folder`, folder };
  }
  return { error: null, folder };
}

/**
 * Why a folder can't be a folder project's here (one with no repository), or null when it can: a folder that is there,
 * outside the runner's own. Judged by where it was just seen to be (`FolderLooks`), as its project is found and its one run
 * is keyed. That its path is full (`isFullPath`) is the caller's to check, before it looks.
 */
export function projectFolderRefusal(
  folder: string,
  seen: FolderSeen,
  rules: Pick<FolderRules, "home" | "forbidden" | "machineName">,
): string | null {
  if (seen.state === "missing") return `${folder} isn't there on ${rules.machineName()} any more`;
  if (seen.state === "file") return `${shortenHome(seen.real, rules.home)} is a file, not a folder`;
  return forbiddenReason(seen.real, rules);
}

/**
 * A folder that work was asked for didn't open in time. A CONFLICT as any refusal of that folder, but told apart from the
 * project having none here, which is for good.
 */
export class FolderSilentError extends AppError {
  constructor(folder: string, waitsFor: string, home: string) {
    super(
      "CONFLICT",
      didntOpen(folder, waitsFor, (one) => shortenHome(one, home)),
    );
  }
}

/**
 * Opens a project's folder before any work in it, or refuses the work. macOS may ask again about a folder set up before the
 * runner updated, and a synchronous read or git there would hold the whole runner until somebody answers. `read` is what is
 * asked of the folder with it (`FolderGate`).
 */
export async function openProjectFolder(
  folder: string,
  {
    gate = folderGate,
    home = homedir(),
    read,
  }: { gate?: FolderGate | undefined; home?: string; read?: () => Promise<unknown> } = {},
): Promise<void> {
  const waitsFor = await gate(folder, read);
  if (waitsFor !== null) throw new FolderSilentError(folder, waitsFor, home);
}

/** How far the suggestion scan looks: deep enough for `~/code/acme/app`, short enough to answer while the user types. */
export interface ScanLimits {
  depth: number;
  folders: number;
  ms: number;
  results: number;
}

export const SCAN_LIMITS: ScanLimits = { depth: 4, folders: 4_000, ms: 2_000, results: 8 };

/** Folders nobody keeps a project in, and that are slow to walk. */
const SKIPPED = new Set(["node_modules", "Library", "AppData", "snap", "go", "venv", "target", "vendor"]);

/** The `origin` URL in a repository's config, read as a file: the scan below looks in too many to run git for each. */
async function originOf(gitDir: string): Promise<string | null> {
  const config = await readFile(join(gitDir, "config"), "utf8").catch(() => "");
  const section = /\[remote\s+"origin"\]([^[]*)/.exec(config)?.[1] ?? "";
  return /^\s*url\s*=\s*(.+?)\s*$/m.exec(section)?.[1] ?? null;
}

/** How a folder's files are read: a check nobody waits for reads them in turn, and throws when they don't answer. */
export type ReadIn = <T>(read: () => Promise<T>) => Promise<T>;
const readNow: ReadIn = (read) => read();

/**
 * The Git directory of the main checkout `folder` is the top of; null when it is the top of none. Its `.git` is a file for
 * a linked worktree and a submodule, which aren't one, and for a checkout made with `--separate-git-dir`, which is.
 */
async function mainGitDir(folder: string, runGit: RunGit, readIn: ReadIn): Promise<string | null> {
  const dotGit = join(folder, ".git");
  const found = await readIn(async () => {
    try {
      return (await stat(dotGit)).isDirectory() ? "folder" : "file";
    } catch (error) {
      const there = () => stat(folder).then(Boolean, () => false);
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && (await there())) return null;
      throw error;
    }
  });
  if (found === null) return null;
  if (found === "folder") return dotGit;
  const asked = ["--absolute-git-dir", "--git-common-dir", "--show-superproject-working-tree"];
  const parsed = await runGit(["rev-parse", ...asked], folder);
  if (parsed.code !== 0) throw new Error(parsed.stderr.trim() || `git can't read ${folder}`);
  const [gitDir = "", common = "", superproject = ""] = parsed.stdout.trim().split("\n");
  const own = await readIn(async () =>
    samePath(await realPathOf(gitDir.trim()), await realPathOf(resolve(folder, common.trim()))),
  );
  return own && !superproject ? gitDir.trim() : null;
}

/**
 * The address of the repository `folder` is the top of a main checkout of, by its `origin`; null for anything else: a
 * folder inside a checkout, a linked worktree, a submodule, one with no `origin` or one that names none. Throws when it
 * can't be told now: the folder isn't there, or git can't read it. Git is asked only where there is a `.git`, as this runs
 * at every step of a folder picker and at every check of a machine; and only once the folder has answered, as starting a
 * process in one that doesn't would hold the runner. `readIn` is how its files are read.
 */
export async function checkoutRepository(
  folder: string,
  runGit: RunGit,
  readIn: ReadIn = readNow,
): Promise<string | null> {
  const gitDir = await mainGitDir(folder, runGit, readIn);
  // Of this folder alone: git would go on to the repository around a broken one.
  return gitDir === null ? null : originAddressOf(await configuredOrigin(folder, runGit, gitDir));
}

/**
 * Main checkouts of `remote` under the home folder, nearest first, `~`-relative: a breadth-first walk that skips
 * hidden folders, symlinks and the folders macOS asks about, stops descending at a repository, and gives up at the limits,
 * with what it found, also when a folder doesn't answer.
 */
export async function suggestCheckouts(
  remote: string,
  rules: Pick<FolderRules, "home" | "forbidden">,
  limits: ScanLimits = SCAN_LIMITS,
  { platform = process.platform, readDir = readFolder }: { platform?: NodeJS.Platform; readDir?: ReadDir } = {},
): Promise<string[]> {
  const found: string[] = [];
  const own = rules.forbidden.map((dir) => realOrNearest(dir));
  const deadline = Date.now() + limits.ms;
  let queue: string[] = [rules.home];
  let seen = 0;
  for (let depth = 0; depth <= limits.depth && queue.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of queue) {
      if (found.length >= limits.results || seen >= limits.folders || Date.now() > deadline) return found;
      seen++;
      let entries: Dirent[] | typeof NO_ANSWER;
      try {
        entries = await inTurn(() => readDir(dir), deadline, dir);
      } catch {
        continue;
      }
      if (entries === NO_ANSWER) return found;
      const git = entries.find((e) => e.name === ".git");
      if (git) {
        // A `.git` file is a linked worktree or a submodule: never a main checkout, and nothing to look in.
        if (git.isDirectory() && dir !== rules.home) {
          const url = await inTurn(() => originOf(join(dir, ".git")), deadline, dir);
          if (url === NO_ANSWER) return found;
          if (url && remoteIdentity(url) === remote) found.push(shortenHome(dir, rules.home));
        }
        if (dir !== rules.home) continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || SKIPPED.has(entry.name)) continue;
        const child = join(dir, entry.name);
        if (macAsksAbout(child, rules.home, platform) || own.some((o) => within(child, o))) continue;
        next.push(child);
      }
    }
    queue = next;
  }
  return found;
}
