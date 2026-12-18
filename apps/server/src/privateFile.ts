import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// JSON files in the data dir that hold a credential, readable by the user only: machine-tokens.json (fleetSecrets.ts)
// and connection.json (fleet/connectionFile.ts), and a local Cortex's cookie-secret.json (signInConfig.ts).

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
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}

/**
 * Like `writePrivateJson`, but only where there is no such file yet: one already there, even put there a moment ago by
 * another process, is kept.
 */
export function createPrivateJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    // A link fails where the name is taken, where a rename would replace it.
    linkSync(tmp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    rmSync(tmp, { force: true });
  }
}
