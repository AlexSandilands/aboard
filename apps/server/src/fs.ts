import type { FsBrowseResult } from "@repo/contracts";
import { existsSync, readdirSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AppError } from "./errors.ts";

/** Pseudo-path that lists drive roots on Windows. */
const DRIVES_PATH = "/";

function expandPath(raw: string, home: string): string {
  const path = raw.trim();
  if (!path) return home;
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(home, path.slice(2));
  return resolve(home, path);
}

let driveCache: { at: number; result: FsBrowseResult } | null = null;

/** Probing unmapped drive letters is slow on Windows (seconds), so results are cached for a minute. */
function listDrives(): FsBrowseResult {
  if (driveCache && Date.now() - driveCache.at < 60_000) return driveCache.result;
  const entries: FsBrowseResult["entries"] = [];
  for (let code = 65; code <= 90; code++) {
    const root = `${String.fromCharCode(code)}:\\`;
    if (existsSync(root)) entries.push({ name: root.slice(0, 2), fullPath: root });
  }
  const result = { path: DRIVES_PATH, parentPath: null, entries };
  driveCache = { at: Date.now(), result };
  return result;
}

const listsDrives = (raw: string, platform: NodeJS.Platform): boolean =>
  platform === "win32" && (raw === "/" || raw === "\\");

export interface FolderListing extends FsBrowseResult {
  /** The symbolic links in it, which may lead to a folder, a file or nothing. */
  links: FsBrowseResult["entries"];
}

/** The order folders are listed in. */
export const byName = (a: { name: string }, b: { name: string }): number =>
  a.name.toLowerCase().localeCompare(b.name.toLowerCase());

/** The folder `browseDirectory` reads for `rawPath`; null for the list of drives. */
export function browsedFolder(
  rawPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string | null {
  const trimmed = (rawPath ?? "").trim();
  return listsDrives(trimmed, platform) ? null : expandPath(trimmed, home);
}

/**
 * Lists the sub-directories of `rawPath` for the folder picker (the `fs.browse` operation, which a machine runs for
 * Cortex): hidden (dot) directories are skipped, `~` and a relative path start from `home`, and on Windows "/" lists
 * the drive roots. The symbolic links in it are listed apart, not followed: one may lead to a drive that doesn't answer.
 */
export function browseDirectory(
  rawPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): FolderListing {
  const path = browsedFolder(rawPath, platform, home);
  if (path === null) return { ...listDrives(), links: [] };
  let stats;
  try {
    stats = statSync(path);
  } catch {
    throw new AppError("NOT_FOUND", `Folder not found: ${path}`);
  }
  if (!stats.isDirectory()) throw new AppError("VALIDATION", `Not a folder: ${path}`);

  let dirents: Dirent[];
  try {
    dirents = readdirSync(path, { withFileTypes: true });
  } catch (error) {
    throw new AppError("VALIDATION", `Cannot read folder: ${path}`, { reason: (error as NodeJS.ErrnoException).code });
  }
  const listed = (wanted: (d: Dirent) => boolean) =>
    dirents
      .filter((d) => !d.name.startsWith(".") && wanted(d))
      .map((d) => ({ name: d.name, fullPath: join(path, d.name) }))
      .sort(byName);

  const parent = dirname(path);
  const parentPath = parent !== path ? parent : platform === "win32" ? DRIVES_PATH : null;
  return { path, parentPath, entries: listed((d) => d.isDirectory()), links: listed((d) => d.isSymbolicLink()) };
}
