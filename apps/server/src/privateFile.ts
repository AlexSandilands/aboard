import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, win32 } from "node:path";
import { messageOf } from "./integrations/util.ts";

// JSON files in the data dir that hold a credential, readable by the user only: machine-tokens.json (fleetSecrets.ts)
// and connection.json (fleet/connectionFile.ts), and a local Cortex's cookie-secret.json (signInConfig.ts).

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
  // private on Windows (R14). Windows has no bits to check, so its DACL is set again once a process, not every read, and
  // in place: writing the file again could put back one another process removed or replaced meanwhile (R3), and a
  // copy that couldn't be restricted would be wider than the file (R2).
  if (platform === "win32") {
    if (!restricted.has(path) && restrictOnWindows(path, run)) restricted.add(path);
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

/** Where the script below finds the file: in the environment, so no path is ever parsed as PowerShell. */
const PATH_VARIABLE = "PRIVATE_FILE_PATH";

/**
 * Makes the file's DACL one protected entry: Full control for the user this process runs as, by the SID in its token.
 * In one update, so no other entry, inherited or granted by name, survives it. It only ever narrows the DACL: a failure
 * before the update leaves it as it was, and one after it (the check, or its answer) leaves the restriction in force.
 * Then reads it back and says the SID only if that is all it holds. A name would be looked up, and a local account
 * with the same short name as a domain one found first (R1).
 */
const RESTRICT_SCRIPT = `
$ErrorActionPreference = 'Stop'
$path = $env:${PATH_VARIABLE}
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object Security.AccessControl.FileSecurity
$acl.SetAccessRuleProtection($true, $false)
$full = [Security.AccessControl.FileSystemRights]::FullControl
$allow = [Security.AccessControl.AccessControlType]::Allow
$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, $full, $allow)))
[IO.File]::SetAccessControl($path, $acl)
$now = [IO.File]::GetAccessControl($path)
$rules = @($now.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
if (-not $now.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value -or
    $rules[0].AccessControlType -ne $allow -or $rules[0].FileSystemRights -ne $full) {
  throw 'Its DACL holds more than this user'
}
"private $($sid.Value)"
`;

/**
 * Windows' own tools by their path in the system folder: one of the same name earlier on PATH (Git for Windows, MSYS2
 * or Cygwin ship a `whoami`; anything can ship a `powershell`) would run in their place.
 */
export const windowsTool = (relative: string, env: NodeJS.ProcessEnv = process.env): string =>
  win32.join(env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows", "System32", relative);

/** Encoded as PowerShell's -EncodedCommand takes it: base64 of UTF-16LE. */
const encodedScript = Buffer.from(RESTRICT_SCRIPT, "utf16le").toString("base64");

/**
 * Windows has no mode bits: a new file takes its folder's ACL, which under the user's profile (the default data dir)
 * is the user's, SYSTEM's and the Administrators' alone, but elsewhere may let every user read it (U-C1c). So the file
 * keeps only the user's own entry, as 0600 does. Windows PowerShell 5.1 is on every Windows this runs on. False, with a
 * warning, when it couldn't say so: the DACL is never wider than before, and the caller tries again.
 */
export function restrictOnWindows(path: string, run: typeof execFileSync = execFileSync): boolean {
  try {
    const said = run(
      windowsTool("WindowsPowerShell\\v1.0\\powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodedScript],
      {
        env: { ...process.env, [PATH_VARIABLE]: path },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
        windowsHide: true,
      },
    );
    // Said only once the DACL read back holds that SID alone.
    if (!/^private S-1-[\d-]+\s*$/m.test(said)) throw new Error(`unexpected answer: ${said.trim().slice(0, 200)}`);
    return true;
  } catch (cause) {
    console.warn(
      `[files] couldn't make ${path} readable by this user alone: check its folder's permissions (${messageOf(cause)})`,
    );
    return false;
  }
}

/**
 * Like `writePrivateJson`, but only where there is no such file yet: one already there, even put there a moment ago by
 * another process, is kept. Throws, and makes none, when Windows couldn't make the new one private.
 */
export function createPrivateJson(
  path: string,
  value: unknown,
  { platform = process.platform, run = execFileSync }: Options = {},
): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  // Made private before it holds anything, as `writePrivateJson` does.
  writeFileSync(tmp, "", { mode: 0o600, flag: "wx" });
  try {
    if (platform === "win32" && !restrictOnWindows(tmp, run)) {
      throw new Error(`Couldn't make ${path} readable by this user alone: check its folder's permissions`);
    }
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
    // A link fails where the name is taken, where a rename would replace it. It shares the restricted file's DACL.
    linkSync(tmp, path);
    if (platform === "win32") restricted.add(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    rmSync(tmp, { force: true });
  }
}
