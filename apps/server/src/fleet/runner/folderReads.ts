import type { Dirent } from "node:fs";
import { opendir, readdir } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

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

/** How long a folder the user chose may take to open: short of the 15 seconds Cortex waits for the whole answer. */
const OPEN_MS = 5_000;
/** How many may be opening at once: with the search's one read, that leaves a file thread for everything else. */
const OPENING_AT_ONCE = 2;

const openAndClose = async (folder: string): Promise<void> => (await opendir(folder)).close();

/**
 * Whether a folder the user chose can be opened now, asked before the synchronous reads and the git of a check: one that
 * waits for an answer to macOS's pop-up would hold the whole runner. True for a folder that isn't there or refuses to
 * open as well, as those answer at once and the check says what is wrong.
 */
export function createFolderGate({
  open = openAndClose,
  ms = OPEN_MS,
}: { open?: (folder: string) => Promise<void>; ms?: number } = {}) {
  const opening = new Map<string, Promise<void>>();
  return async (folder: string): Promise<boolean> => {
    const deadline = Date.now() + ms;
    for (;;) {
      // The same folder is opened once, however often it is asked for: a path is checked again at every pause in typing.
      const same = opening.get(folder);
      if (same) return settlesBy(same, deadline);
      if (opening.size < OPENING_AT_ONCE) break;
      if (!(await settlesBy(Promise.race(opening.values()), deadline))) return false;
    }
    const forget = () => void opening.delete(folder);
    const own = open(folder).then(forget, forget);
    opening.set(folder, own);
    return settlesBy(own, deadline);
  };
}

/** One for the whole runner, as the file threads are. */
export const folderOpens = createFolderGate();
export type FolderOpens = typeof folderOpens;

/** What to say of a folder that didn't open in time. */
export const didntOpen = (shown: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "darwin"
    ? `${shown} didn't open. macOS may be asking for permission on that Mac's screen: answer it there, then try again`
    : `${shown} didn't open in time; check the drive it is on, then try again`;
