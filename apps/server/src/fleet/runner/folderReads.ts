import type { Dirent } from "node:fs";
import { opendir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { driveOf } from "./folderDrives.ts";

// Reading folders that may never answer (docs/features/fleet.md#projects-on-a-machine). macOS holds a read of a folder it
// protects until somebody answers its pop-up, and a dead network drive can hold one for as long.

/** The home folder's own folders macOS asks about before a program may read them. */
const ASKED_ABOUT = new Set(["Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures", "Public"]);

/** Whether reading `folder` makes macOS ask its user: only right for a folder the user chose. */
export const macAsksAbout = (folder: string, home: string, platform: NodeJS.Platform): boolean =>
  platform === "darwin" && dirname(folder) === resolve(home) && ASKED_ABOUT.has(basename(folder));

/** The first part of `path` below `parent`, or null when it isn't in it. Case is ignored, as a Mac's disk does. */
function firstBelow(parent: string, path: string): string | null {
  const below = relative(parent.toLowerCase(), path.toLowerCase());
  if (!below || below.startsWith("..") || isAbsolute(below)) return null;
  return below.split(sep)[0] ?? null;
}

/**
 * What macOS asks about when `folder` is read: the home folder's own folder it is or is in, or its drive under `/Volumes`.
 * One pop-up holds every read under it. Null for a folder nothing is asked about.
 */
function askedWith(folder: string, home: string, platform: NodeJS.Platform): string | null {
  if (platform !== "darwin") return null;
  const path = resolve(folder);
  const own = firstBelow(resolve(home), path);
  const asked = [...ASKED_ABOUT].find((name) => name.toLowerCase() === own);
  if (asked) return join(home, asked);
  const volume = firstBelow(resolve("/Volumes"), path);
  return volume ? join("/Volumes", volume) : null;
}

/**
 * Whether reading `folder` makes macOS ask about something that reading `chosen`, a folder the user picked, doesn't: such
 * a folder is left alone.
 */
export function asksBeyond(chosen: string, folder: string, home: string, platform: NodeJS.Platform): boolean {
  const asked = askedWith(folder, home, platform);
  return asked !== null && asked !== askedWith(chosen, home, platform);
}

export type ReadDir = (dir: string) => Promise<Dirent[]>;

export const readFolder: ReadDir = (dir) => readdir(dir, { withFileTypes: true });

/** Whether `work` settles before `deadline` (a time as `Date.now()` gives it). It goes on either way. */
export async function settlesBy(work: Promise<unknown>, deadline: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((done) => {
    timer = setTimeout(() => done(false), Math.max(0, deadline - Date.now()));
  });
  const settled = work.then(
    () => true,
    () => true,
  );
  try {
    return await Promise.race([settled, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The folders being read now, one entry a read. */
const beingRead = new Set<{ folder: string }>();

/** Names what may never answer, for the log of a process that ends without it (endProcess.ts). */
export const foldersBeingRead = (): string[] => [...new Set([...beingRead].map(({ folder }) => folder))];

/** `work`, a read of `folder`, named by `foldersBeingRead` until it settles. */
function whileRead<T>(folder: string, work: Promise<T>): Promise<T> {
  const one = { folder };
  beingRead.add(one);
  return work.finally(() => beingRead.delete(one));
}

/** What a read that didn't answer in time gives. */
export const NO_ANSWER = Symbol("no answer");

/**
 * Reads one at a time, each given up at its caller's deadline. A read that never returns keeps its place, as it keeps one
 * of Node's few file threads: those after it give up too, at once while one given up on is still out, instead of taking
 * the other threads. `folder` is what the read is of, for the log.
 */
export function createTurns() {
  let reading: Promise<unknown> | null = null;
  /** The one reading now was given up on: waiting for it again would only take time. */
  let overdue = false;
  return async <T>(read: () => Promise<T>, deadline: number, folder?: string): Promise<T | typeof NO_ANSWER> => {
    for (;;) {
      // Looked at again after each wait: another caller may have taken the turn first.
      const before = reading;
      if (!before) break;
      if (overdue || !(await settlesBy(before, deadline))) return NO_ANSWER;
    }
    const own = folder === undefined ? read() : whileRead(folder, read());
    const free = () => {
      reading = null;
      overdue = false;
    };
    const mine = (reading = own.then(free, free));
    if (await settlesBy(own, deadline)) return own;
    if (reading === mine) overdue = true;
    return NO_ANSWER;
  };
}

/**
 * One for the whole runner, for reads of folders nobody chose: the searches for clones and what the folder picker looks up
 * beside the folder it lists. A folder that never answers so holds one file thread, whoever came upon it.
 */
export const inTurn = createTurns();
export type InTurn = typeof inTurn;

/** How long a folder may take to open: short of the 15 seconds Cortex waits for the whole answer. */
const OPEN_MS = 5_000;
/** How many may be opening at once: with the one of `inTurn`, that leaves a file thread for everything else. */
const OPENING_AT_ONCE = 2;

const openAndClose = async (folder: string): Promise<void> => (await opendir(folder)).close();

/** A folder that has one of the places, from the search for its drive until it answered all that is asked of it. */
interface Opening {
  folder: string;
  /** What it shares its place with: what macOS asks about, else its drive; null while that is being found out. */
  key: string | null;
  asked: boolean;
  /** Null once it opened (or refused to); else its drive, which another folder was opening on: it gave its place back. */
  done: Promise<string | null>;
}

/**
 * Opens a folder before the synchronous reads and the git of whoever asks: one that waits for an answer to macOS's pop-up
 * would hold the whole runner. Null once it opened, else the folder still waited for: `folder`, or another that has the
 * place it needs. Null for a folder that isn't there or refuses to open as well, as those answer at once and the caller
 * says what is wrong. `read` is what else is asked of the folder right away, once it opened: it is part of what must be
 * done in time, and one that isn't keeps the place until it is, as it keeps a file thread. So does finding its drive.
 */
export function createFolderGate({
  open = openAndClose,
  ms = OPEN_MS,
  home = homedir(),
  platform = process.platform,
  drive = (folder) => driveOf(folder, { home, platform }),
}: {
  open?: (folder: string) => Promise<void>;
  ms?: number;
  home?: string;
  platform?: NodeJS.Platform;
  /** What a folder shares its place with: those on one dead drive take one, not both. It may never answer either. */
  drive?: (folder: string) => Promise<string>;
} = {}) {
  /** A path is checked again at every pause in typing, so one that is here already isn't opened beside itself. */
  const opening = new Set<Opening>();

  const start = (folder: string, key: string | null, asked: boolean, read?: () => Promise<unknown>): Opening => {
    const one: Opening = { folder, key, asked, done: Promise.resolve(null) };
    const work = async (): Promise<string | null> => {
      if (one.key === null) {
        const found = await drive(folder).catch(() => folder);
        if ([...opening].some((other) => other.key === found)) return found;
        one.key = found;
      }
      // Refusing to open is an answer too, and `read` says what it is then (a file, say).
      await open(folder).catch(() => {});
      await read?.().catch(() => {});
      return null;
    };
    opening.add(one);
    one.done = whileRead(folder, work()).finally(() => opening.delete(one));
    return one;
  };

  return async (folder: string, read?: () => Promise<unknown>): Promise<string | null> => {
    const deadline = Date.now() + ms;
    let key = askedWith(folder, home, platform);
    const asked = key !== null;
    for (;;) {
      const same = [...opening].find((one) => one.folder === folder || (key !== null && one.key === key));
      if (same) {
        if (!(await settlesBy(same.done, deadline))) return folder;
        const elsewhere = await same.done;
        if (same.folder !== folder) continue;
        if (elsewhere === null && !read) return null;
        key ??= elsewhere;
        continue;
      }
      // Only one pop-up is waited for at a time, so the other place is left for the folders nothing is asked about.
      const inTheWay = [...opening].filter((one) => opening.size >= OPENING_AT_ONCE || (asked && one.asked));
      const [first] = inTheWay;
      if (first) {
        if (await settlesBy(Promise.race(inTheWay.map((one) => one.done)), deadline)) continue;
        return first.asked && first.key !== null ? first.key : first.folder;
      }
      const own = start(folder, key, asked, read);
      if (!(await settlesBy(own.done, deadline))) return folder;
      const elsewhere = await own.done;
      if (elsewhere === null) return null;
      key = elsewhere;
    }
  };
}

/** One for the whole runner, as the file threads are. */
export const folderGate = createFolderGate();
export type FolderGate = typeof folderGate;

/** What to say of a folder that didn't open in time, as `waitsFor` (what the gate gave) didn't. */
export function didntOpen(
  folder: string,
  waitsFor: string,
  shown: (folder: string) => string,
  platform: NodeJS.Platform = process.platform,
): string {
  const what =
    folder === waitsFor
      ? `${shown(folder)} didn't open`
      : `${shown(folder)} has to wait: ${shown(waitsFor)} is still opening`;
  return platform === "darwin"
    ? `${what}. macOS may be asking for permission on that Mac's screen: answer it there, then try again`
    : `${what}${folder === waitsFor ? " in time" : ""}; check the drive it is on, then try again`;
}
