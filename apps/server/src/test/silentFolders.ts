import { realpath, stat } from "node:fs/promises";
import type { FolderFiles } from "../fleet/runner/folderLooks.ts";
import { isInside } from "../sail/worktrees.ts";

/** File functions as a network drive that stopped answering leaves them: silent for `folders` and all in them. */
export function silentFolders(...folders: string[]) {
  const silent = new Set(folders);
  const asked: string[] = [];
  const waiting: Array<() => void> = [];
  const answering =
    <T>(read: (path: string) => Promise<T>) =>
    async (path: string): Promise<T> => {
      asked.push(path);
      // Resolved, as Windows reads `/mnt/nas/app` with either slash.
      if ([...silent].some((folder) => isInside(path, folder))) await new Promise<void>((done) => waiting.push(done));
      return read(path);
    };
  const files: FolderFiles = {
    realpath: answering((path) => realpath(path)),
    stat: answering((path) => stat(path)),
  };
  return {
    files,
    /** Every path asked about, in order. */
    asked,
    silence: (folder: string) => void silent.add(folder),
    /** The drive is back: what waited is answered, and so is everything after it. */
    async release() {
      silent.clear();
      for (const done of waiting.splice(0)) done();
      await new Promise((done) => setTimeout(done, 20));
    },
  };
}
