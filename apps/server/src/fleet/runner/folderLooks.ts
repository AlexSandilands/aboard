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
    const found = await turn(() => {
      began = true;
      return work();
    }, deadline);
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
  /** Whether the path is written as in the folder. */
  written: (path: string) => boolean;
  /** Looks up the paths that need it, before `real` is asked about them. */
  look: (paths: Iterable<string>) => Promise<void>;
  /** Where the path really is, as `canonicalPath` says it; as last seen or as written for one that didn't answer. */
  real: (path: string) => string;
}

/**
 * Tells what is in `dir`, one of the runner's own folders, from what is in a project's. A path written as in `dir` is on
 * the runner's own disk and read as it is; any other may be on a drive that doesn't answer, so it goes by a look.
 */
export function ownFolder(dir: string, looks: FolderLooks = folderLooks): OwnFolder {
  const root = canonicalPath(dir);
  const written = (path: string) => isInside(path, dir) || isInside(path, root);
  return {
    root,
    written,
    look: async (paths: Iterable<string>): Promise<void> => {
      const elsewhere = [...paths].filter((path) => !written(path));
      if (elsewhere.length > 0) await looks.look(elsewhere);
    },
    real: (path: string): string => (written(path) ? canonicalPath(path) : looks.place(path).real),
  };
}
