import type { Dirent } from "node:fs";
import { opendir, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

// Reading folders that may never answer (docs/features/fleet.md#projects-on-a-machine). macOS holds a read of a folder it
// protects until somebody answers its pop-up, and a dead network drive can hold one for as long.

/** The home folder's own folders macOS asks about before a program may read them. */
const ASKED_ABOUT = new Set(["Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures", "Public"]);

/** Whether reading `folder` makes macOS ask its user: only right for a folder the user chose. */
export const macAsksAbout = (folder: string, home: string, platform: NodeJS.Platform): boolean =>
  platform === "darwin" && dirname(folder) === resolve(home) && ASKED_ABOUT.has(basename(folder));

export type ReadDir = (dir: string) => Promise<Dirent[]>;

export const readFolder: ReadDir = (dir) => readdir(dir, { withFileTypes: true });

/** Whether `work` settles before `deadline` (a time as `Date.now()` gives it). It goes on either way. */
async function settlesBy(work: Promise<unknown>, deadline: number): Promise<boolean> {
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

/** What a read that didn't answer in time gives. */
export const NO_ANSWER = Symbol("no answer");

/**
 * Reads one at a time, each given up at its caller's deadline. A read that never returns keeps its place, as it keeps one
 * of Node's few file threads: those after it give up too, instead of taking the other threads.
 */
export function createTurns() {
  let reading: Promise<unknown> | null = null;
  return async <T>(read: () => Promise<T>, deadline: number): Promise<T | typeof NO_ANSWER> => {
    for (;;) {
      // Looked at again after each wait: another caller may have taken the turn first.
      const before = reading;
      if (!before) break;
      if (!(await settlesBy(before, deadline))) return NO_ANSWER;
    }
    const own = read();
    const free = () => void (reading = null);
    reading = own.then(free, free);
    return (await settlesBy(own, deadline)) ? own : NO_ANSWER;
  };
}

/** How long a folder may take to open: short of the 15 seconds Cortex waits for the whole answer. */
const OPEN_MS = 5_000;
/** How many may be opening at once: with the search's one read, that leaves a file thread for everything else. */
const OPENING_AT_ONCE = 2;

const openAndClose = async (folder: string): Promise<void> => (await opendir(folder)).close();

/**
 * What macOS asks about when `folder` is read: the home folder's own folder it is in, or its drive under `/Volumes`. One
 * pop-up holds every read under it. Null for a folder nothing is asked about. Names ignore case, as a Mac's disk does.
 */
function askedWith(folder: string, home: string, platform: NodeJS.Platform): string | null {
  if (platform !== "darwin") return null;
  const path = resolve(folder);
  const under = (parent: string): string | null =>
    path.toLowerCase().startsWith(`${parent.toLowerCase()}/`)
      ? (path.slice(parent.length + 1).split("/")[0] ?? null)
      : null;
  const own = under(resolve(home))?.toLowerCase();
  const asked = [...ASKED_ABOUT].find((name) => name.toLowerCase() === own);
  if (asked) return join(home, asked);
  const volume = under("/Volumes");
  return volume ? join("/Volumes", volume) : null;
}

/**
 * Opens a folder before the synchronous reads and the git of whoever asks: one that waits for an answer to macOS's pop-up
 * would hold the whole runner. Null once it opened, else the folder still waited for: `folder`, or another that has the
 * place it needs. Null for a folder that isn't there or refuses to open as well, as those answer at once and the caller
 * says what is wrong.
 */
export function createFolderGate({
  open = openAndClose,
  ms = OPEN_MS,
  home = homedir(),
  platform = process.platform,
}: {
  open?: (folder: string) => Promise<void>;
  ms?: number;
  home?: string;
  platform?: NodeJS.Platform;
} = {}) {
  /** By what macOS asks about, else the folder itself: a path is checked again at every pause in typing. */
  const opening = new Map<string, { folder: string; asked: boolean; done: Promise<void> }>();
  return async (folder: string): Promise<string | null> => {
    const deadline = Date.now() + ms;
    const asked = askedWith(folder, home, platform);
    const key = asked ?? folder;
    for (;;) {
      const same = opening.get(key);
      if (same) {
        if (!(await settlesBy(same.done, deadline))) return folder;
        if (same.folder === folder) return null;
        continue;
      }
      // Only one pop-up is waited for at a time, so the other place is left for the folders nothing is asked about.
      const inTheWay = [...opening].filter(([, one]) => opening.size >= OPENING_AT_ONCE || (asked && one.asked));
      const [first] = inTheWay;
      if (!first) break;
      if (!(await settlesBy(Promise.race(inTheWay.map(([, one]) => one.done)), deadline))) return first[0];
    }
    const forget = () => void opening.delete(key);
    const done = open(folder).then(forget, forget);
    opening.set(key, { folder, asked: asked !== null, done });
    return (await settlesBy(done, deadline)) ? null : folder;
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
