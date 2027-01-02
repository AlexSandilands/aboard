import { lstatSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonicalPath, isInside, keyOfReal } from "../../sail/worktrees.ts";
import { inTurn, NO_ANSWER, type InTurn } from "./folderReads.ts";

// Where the configured folders of a machine are and whether they are there, looked up without holding the runner
// (docs/features/fleet.md#projects-on-a-machine). `existsSync` and `realpathSync` of one on a network drive that stopped
// answering would stop everything here, timers included.

/** The file functions a look uses; a test's may never answer. */
export interface FolderFiles {
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<{ isDirectory(): boolean }>;
}

/** Where a folder is, as `canonicalPath` and `folderKey` say it. */
export interface FolderPlace {
  real: string;
  key: string;
}

export interface FolderSeen extends FolderPlace {
  state: "folder" | "file" | "missing";
}

/** How long the looks of one list take at the most: they run beside answers Cortex waits 15 seconds for. */
export const LOOK_MS = 2_000;

export interface FolderLooks {
  /**
   * The folders as they are now. One that didn't answer in time is left out, and so are those after it: they are looked
   * at one at a time (`inTurn`). While a read given up on earlier is still out, nothing is looked at.
   */
  look(paths: Iterable<string>, ms?: number): Promise<ReadonlyMap<string, FolderSeen>>;
  /**
   * One folder, now and not in turn, so another's silence says nothing about it. It may never answer: only for the place
   * a `FolderGate` gives (its `read`), which ends the wait and bounds how many are out.
   */
  lookOpened(path: string): Promise<FolderSeen>;
  /** The folder as it was last seen, however long ago; null for one that never answered since the runner started. */
  last(path: string): FolderSeen | null;
  /** Where the folder was when last seen, else its path as written. */
  place(path: string): FolderPlace;
  /** Whether the folder itself didn't answer in time when last looked at, not another it had to wait for. */
  silent(path: string): boolean;
  /** Any other read in the folder, in turn with the looks and counted as one of them. */
  read<T>(path: string, work: () => Promise<T>, deadline: number): Promise<T | typeof NO_ANSWER>;
  /** The paths once each, with those that didn't answer last time after the others. */
  silentLast(paths: Iterable<string>): string[];
}

/** `canonicalPath` without holding the runner: NO_ANSWER when `late` says its time was over before it was done. */
export async function realPathOf(path: string): Promise<string>;
export async function realPathOf(
  path: string,
  files: FolderFiles,
  late: () => boolean,
): Promise<string | typeof NO_ANSWER>;
export async function realPathOf(
  path: string,
  files: FolderFiles = { realpath, stat },
  late: () => boolean = () => false,
): Promise<string | typeof NO_ANSWER> {
  const real = (at: string) => files.realpath(at).catch(() => null);
  const found = await real(isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`);
  if (late()) return NO_ANSWER;
  if (found !== null) return found;
  const full = resolve(path);
  for (let existing = full; ; existing = dirname(existing)) {
    const there = await files.stat(existing).then(
      () => true,
      () => false,
    );
    if (late()) return NO_ANSWER;
    if (!there && dirname(existing) !== existing) continue;
    const parent = await real(existing);
    if (late()) return NO_ANSWER;
    return parent === null ? full : join(parent, relative(existing, full));
  }
}

export function createFolderLooks({
  files = { realpath, stat },
  turn = inTurn,
}: { files?: FolderFiles; turn?: InTurn } = {}): FolderLooks {
  const seen = new Map<string, FolderSeen>();
  const slow = new Set<string>();

  /** Stops between two calls once its time is over: a drive that fails each only after a minute would keep the turn. */
  async function see(path: string): Promise<FolderSeen>;
  async function see(path: string, deadline: number): Promise<FolderSeen | typeof NO_ANSWER>;
  async function see(path: string, deadline = Infinity): Promise<FolderSeen | typeof NO_ANSWER> {
    const late = () => Date.now() > deadline;
    const state = await files.stat(path).then(
      (found) => (found.isDirectory() ? ("folder" as const) : ("file" as const)),
      () => "missing" as const,
    );
    const real = late() ? NO_ANSWER : await realPathOf(path, files, late);
    if (real === NO_ANSWER) return NO_ANSWER;
    const found: FolderSeen = { state, real, key: keyOfReal(real) };
    seen.set(path, found);
    return found;
  }

  const read: FolderLooks["read"] = async (path, work, deadline) => {
    if (Date.now() > deadline) return NO_ANSWER;
    let began = false;
    const found = await turn(
      () => {
        began = true;
        return work();
      },
      deadline,
      path,
    );
    if (found !== NO_ANSWER) slow.delete(path);
    else if (began) slow.add(path);
    return found;
  };

  const silentLast: FolderLooks["silentLast"] = (paths) => {
    const all = [...new Set(paths)];
    return [...all.filter((path) => !slow.has(path)), ...all.filter((path) => slow.has(path))];
  };

  return {
    async look(paths, ms = LOOK_MS) {
      const deadline = Date.now() + ms;
      const found = new Map<string, FolderSeen>();
      for (const path of silentLast(paths)) {
        const one = await read(path, () => see(path, deadline), deadline);
        if (one === NO_ANSWER) break;
        found.set(path, one);
      }
      return found;
    },

    lookOpened: (path) => see(path),

    last: (path) => seen.get(path) ?? null,

    place(path) {
      const known = seen.get(path);
      if (known) return known;
      const real = resolve(path);
      return { real, key: keyOfReal(real) };
    },

    silent: (path) => slow.has(path),
    read,
    silentLast,
  };
}

/** One for the whole runner, so what one part of it last saw of a folder is known to the others. */
export const folderLooks = createFolderLooks();

export interface OwnFolder {
  root: string;
  /** Whether the path is in the folder with no link on the way: on the runner's own disk, so it can be read as it is. */
  plain: (path: string) => boolean;
  /** Looks up the paths that need it, before `real` is asked about them. */
  look: (paths: Iterable<string>) => Promise<void>;
  /** Where the path really is, as `canonicalPath` says it; as last seen or as written for one that didn't answer. */
  real: (path: string) => string;
  /** Whether it can't be told if the path is in the folder: written as in it, but through a link that never answered. */
  unsure: (path: string) => boolean;
}

/**
 * Tells what is in `dir`, one of the runner's own folders, from what is in a project's. Any path may be on a drive that
 * doesn't answer, also one written as in `dir`, as a checkout there may hold a link to such a drive: so all go by a look
 * but those that no link leads out of `dir`, which are asked of the runner's own disk only.
 */
export function ownFolder(dir: string, looks: FolderLooks = folderLooks): OwnFolder {
  const root = canonicalPath(dir);
  /** The part of the path below the folder; null for one that isn't written as in it. */
  const below = (path: string): string | null => {
    const base = [dir, root].find((one) => isInside(path, one));
    return base === undefined ? null : relative(resolve(base), resolve(path));
  };
  const plain = (path: string): boolean => {
    const rest = below(path);
    // After a link, `..` leads elsewhere than it reads.
    if (rest === null || path.split(/[\\/]/).includes("..")) return false;
    let at = root;
    for (const part of rest.split(sep).filter(Boolean)) {
      at = join(at, part);
      try {
        // Asks the folder the part is in, which no link led to: never what a link leads to.
        const found = lstatSync(at, { throwIfNoEntry: false });
        if (!found) return true;
        if (found.isSymbolicLink()) return false;
      } catch {
        // Not to be looked at (no permission, too long a name).
        return false;
      }
    }
    return true;
  };
  return {
    root,
    plain,
    look: async (paths) => {
      const elsewhere = [...paths].filter((path) => !plain(path));
      if (elsewhere.length > 0) await looks.look(elsewhere);
    },
    real: (path) => {
      if (plain(path)) return canonicalPath(path);
      const seen = looks.last(path);
      if (seen) return seen.real;
      const rest = below(path);
      return rest === null ? looks.place(path).real : join(root, rest);
    },
    unsure: (path) => below(path) !== null && !plain(path) && looks.last(path) === null,
  };
}
