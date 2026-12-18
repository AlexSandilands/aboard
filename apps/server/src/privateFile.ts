import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";

// JSON files in the data dir that hold a credential, readable by the user only: machine-tokens.json (fleetSecrets.ts)
// and connection.json (fleet/connectionFile.ts).

/** The files whose Windows ACL this process has made the user's alone, by writing them or as it read them. */
const restricted = new Set<string>();

interface Options {
  platform?: NodeJS.Platform;
  run?: typeof execFileSync;
}

/** What the file holds, or null when there is none. Anything else that keeps it from being read is an error. */
export function readPrivateJson(
  path: string,
  { platform = process.platform, run = execFileSync }: Options = {},
): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  // Something else (a copy, a restore of the folder) may have widened it, or it was written before files were kept
  // private on Windows (R14). Windows has no bits to check, so its ACL is repaired once a process, not every read, and
  // in place: writing the file again could put back one another process removed or replaced meanwhile (R3), and a
  // copy that couldn't be restricted would be wider than the file (R2).
  if (platform === "win32") {
    if (!restricted.has(path) && repairOnWindows(path, run)) restricted.add(path);
  } else if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  return JSON.parse(text);
}

/** Throws, and leaves the file as it was, when Windows couldn't make the new one private. */
export function writePrivateJson(
  path: string,
  value: unknown,
  { platform = process.platform, run = execFileSync }: Options = {},
): void {
  mkdirSync(dirname(path), { recursive: true });
  // Made private before it holds anything, then moved into place, so the contents are never readable by others and a
  // crash can't leave half a file.
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, "", { mode: 0o600, flag: "wx" });
  try {
    if (platform === "win32" && !restrictOnWindows(tmp, run)) {
      throw new Error(`Couldn't make ${path} readable by this user alone: check its folder's permissions`);
    }
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  // A new file, made the user's alone before it held anything: the next read has nothing to repair.
  if (platform === "win32") restricted.add(path);
}

/**
 * An existing file's ACL, taken back to the user's entry in place: inheritance off and the user's entry alone granted,
 * which never widens it, then every other entry the file lists removed, as one somebody granted on it by name (R7).
 * Best effort, with a warning: false leaves the next read to try again.
 */
function repairOnWindows(path: string, run: typeof execFileSync): boolean {
  if (!restrictOnWindows(path, run)) return false;
  try {
    const listing = run("icacls", [path], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
    // `<path> DOMAIN\name:(perms)` on the first line, one more entry on each line after it, then a summary.
    const names = listing
      .split(/\r?\n/)
      .map((line, i) => (i === 0 && line.startsWith(path) ? line.slice(path.length) : line).trim())
      .filter((line) => line.includes(":("))
      .map((line) => line.slice(0, line.indexOf(":(")));
    const me = userInfo().username.toLowerCase();
    const mine = (name: string) => (name.split("\\").pop() ?? name).toLowerCase() === me;
    // Its own entry not found by name: removing the rest could lock the user out of their own file.
    if (!names.some(mine)) throw new Error(`no entry for ${me}`);
    const others = names.filter((name) => !mine(name));
    if (others.length > 0) run("icacls", [path, "/remove", ...others], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    console.warn(`[files] couldn't make ${path} readable by this user alone: check its folder's permissions`);
    return false;
  }
}

/**
 * Windows has no mode bits: a new file takes its folder's ACL, which under the user's profile (the default data dir)
 * is the user's, SYSTEM's and the Administrators' alone, but elsewhere may let every user read it (U-C1c). So the file
 * keeps only the user's own entry, as 0600 does. False, with a warning, when icacls couldn't.
 */
export function restrictOnWindows(path: string, run: typeof execFileSync = execFileSync): boolean {
  try {
    run("icacls", [path, "/inheritance:r", "/grant:r", `${userInfo().username}:F`], {
      stdio: "ignore",
      timeout: 10_000,
    });
    return true;
  } catch {
    console.warn(`[files] couldn't make ${path} readable by this user alone: check its folder's permissions`);
    return false;
  }
}
