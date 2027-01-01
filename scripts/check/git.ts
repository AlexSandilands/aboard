import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));

export function git(...args: string[]): string {
  // No lock and no prompt: several agents' checks run in worktrees of one repository.
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 29, env, stdio: "pipe" });
}

export function tryGit(...args: string[]): string | null {
  try {
    return git(...args);
  } catch {
    return null;
  }
}

/** One changed run of lines. With `oldCount` 0 the new lines went in after `oldStart`. */
export interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  removed: string[];
  added: string[];
}

export interface FileChange {
  /** The path now, or the path it had when it is deleted. */
  path: string;
  /** The path before: another one when it was renamed, null when it is new. */
  oldPath: string | null;
  deleted: boolean;
  hunks: Hunk[];
}

/** git quotes a path with special characters, as a C string. */
function unquote(path: string): string {
  if (!path.startsWith('"')) return path;
  const bytes: number[] = [];
  const body = path.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") bytes.push(...Buffer.from(body[i]!));
    else if (/[0-7]/.test(body[i + 1]!)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else bytes.push(({ n: 10, t: 9 } as Record<string, number>)[body[++i]!] ?? body.charCodeAt(i));
  }
  return Buffer.from(bytes).toString("utf8");
}

/** Reads `git diff -U0`. Lines are counted by the hunk headers, so a changed line that looks like a header is no risk. */
export function parseDiff(text: string): FileChange[] {
  const changes: FileChange[] = [];
  const lines = text.split("\n");
  let file: FileChange | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("diff --git ")) {
      // The names are read from the lines below; a file with none of them (a mode change) has equal names here.
      const same = /^diff --git (?:a\/(.*) b\/\1|"a\/(.*)" "b\/\2")$/.exec(line);
      const path = same?.[1] ?? (same?.[2] === undefined ? "" : unquote(`"${same[2]}"`));
      file = { path, oldPath: path, deleted: false, hunks: [] };
      changes.push(file);
    } else if (!file) continue;
    else if (line.startsWith("new file mode")) file.oldPath = null;
    else if (line.startsWith("deleted file mode")) file.deleted = true;
    else if (line.startsWith("rename from ")) file.oldPath = unquote(line.slice(12));
    else if (line.startsWith("rename to ")) file.path = unquote(line.slice(10));
    else if (line.startsWith("@@ ")) {
      const at = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)!;
      const hunk: Hunk = {
        oldStart: Number(at[1]),
        oldCount: Number(at[2] ?? 1),
        newStart: Number(at[3]),
        newCount: Number(at[4] ?? 1),
        removed: [],
        added: [],
      };
      while (hunk.removed.length < hunk.oldCount || hunk.added.length < hunk.newCount) {
        const body = lines[++i];
        if (body === undefined) throw new Error(`git's diff of ${file.path} ends in the middle of a change`);
        if (body.startsWith("-")) hunk.removed.push(body.slice(1));
        else if (body.startsWith("+")) hunk.added.push(body.slice(1));
      }
      file.hunks.push(hunk);
    }
  }
  return changes;
}

const DIFF = ["-c", "core.quotePath=true", "diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv"];

/** What changed from `from` to `to`, or to the files as they are now when `to` is left out. */
export function diff(from: string, to?: string): FileChange[] {
  return parseDiff(git(...DIFF, "-M", "--src-prefix=a/", "--dst-prefix=b/", from, ...(to ? [to] : []), "--"));
}

/** Files git doesn't know yet, as new ones. */
export function untracked(): FileChange[] {
  return git("ls-files", "--others", "--exclude-standard", "-z")
    .split("\0")
    .filter(Boolean)
    .map((path) => ({ path, oldPath: null, deleted: false, hunks: [] }));
}

/** Where line `line` of the older side is on the newer one. A line that changed answers the place its change went to. */
export function shiftLine(hunks: Hunk[], line: number): number {
  let shift = 0;
  for (const hunk of hunks) {
    // An insertion (oldCount 0) goes in after oldStart, so that line itself stays where it is.
    const first = hunk.oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart;
    if (line < first) break;
    if (line < first + hunk.oldCount) {
      return Math.max(
        1,
        hunk.newCount === 0 ? hunk.newStart : hunk.newStart + Math.min(line - first, hunk.newCount - 1),
      );
    }
    shift += hunk.newCount - hunk.oldCount;
  }
  return line + shift;
}
