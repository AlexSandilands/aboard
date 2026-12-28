import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

// Writing that is on the disk when it returns: what an update does next depends on it after a power cut (ADR 0057).

/** Flushes a file or a folder's list of names. Windows can't open a folder, and has no service of ours either. */
export function flush(path: string): void {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if (["EISDIR", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
  try {
    fsyncSync(fd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  } finally {
    closeSync(fd);
  }
}

/**
 * Flushes a folder with everything in it, one after the other and off the main thread: what was unpacked there may be only in
 * memory for half a minute.
 */
export async function flushFolder(folder: string): Promise<void> {
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() || entry.isDirectory()) await flushAsync(join(entry.parentPath, entry.name));
  }
  await flushAsync(folder);
}

async function flushAsync(path: string): Promise<void> {
  const file = await open(path, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

/** Puts `text` at `path` in one step: a reader finds the old file or the whole new one, also after a power cut. */
export function writeDurably(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, text, { flush: true });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  flush(dirname(path));
}

export function removeDurably(path: string): void {
  rmSync(path, { force: true });
  try {
    flush(dirname(path));
  } catch (error) {
    // No folder: nothing was there to remove.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** What the file holds, or null when there is none. One that doesn't read throws. */
export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
