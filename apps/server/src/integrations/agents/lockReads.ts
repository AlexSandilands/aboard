import { createTurns, NO_ANSWER } from "../../fleet/runner/folderReads.ts";

// Looking a CLI's lock files up on the disk without holding the runner: its home may be on a drive that stopped answering.

/** Reads about the lock files; rejects when one fails or doesn't answer in time. */
export type ReadLocks = <T>(read: () => Promise<T>) => Promise<T>;

/** One read at a time, so that one that never returns holds one of Node's few file threads and polls don't add to it. */
export function createLockReads(ms = 5_000): ReadLocks {
  const inTurn = createTurns();
  return async (read) => {
    const found = await inTurn(read, Date.now() + ms);
    if (found === NO_ANSWER) throw new Error("the folder of the lock files doesn't answer");
    return found;
  };
}

/** One for the whole process. Not the folder looks' turn: a project's dead drive says nothing about the CLIs' homes. */
export const readLocks = createLockReads();

/** What was looked up, or null when it isn't there. Any other failure says nothing of who has it open, so it rejects. */
export const unlessMissing = <T>(found: Promise<T>): Promise<T | null> =>
  found.catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
