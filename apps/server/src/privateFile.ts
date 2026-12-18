import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";

// JSON files in the data dir that hold a credential, readable by the user only: machine-tokens.json (fleetSecrets.ts)
// and connection.json (fleet/connectionFile.ts).

/** What the file holds, or null when there is none. Anything else that keeps it from being read is an error. */
export function readPrivateJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  // Something else (a copy, a restore of the folder) may have widened it; Windows has no such bits to check.
  if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  return JSON.parse(text);
}

export function writePrivateJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  // Made private before it holds anything, then moved into place, so the contents are never readable by others and a
  // crash can't leave half a file.
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, "", { mode: 0o600, flag: "wx" });
  if (process.platform === "win32") restrictOnWindows(tmp);
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

/**
 * Windows has no mode bits: a new file takes its folder's ACL, which under the user's profile (the default data dir)
 * is the user's, SYSTEM's and the Administrators' alone, but elsewhere may let every user read it (U-C1c). So the file
 * keeps only the user's own entry, as 0600 does. Best effort: a folder the user chose is theirs to protect otherwise.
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
