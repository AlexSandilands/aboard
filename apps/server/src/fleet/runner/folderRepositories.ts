import { existsSync, type Stats } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { originAddressOf, type FsBrowseResult } from "@repo/contracts";

// Which of the folders in a listing are git repositories, for a picker that shows them all. Read from their files: a home
// folder can have hundreds, and a git process for each would take longer than whoever waits for the list.

/** How many folders are read at once. */
const AT_ONCE = 32;
/** A config file larger than this isn't one git wrote. */
const MAX_CONFIG_BYTES = 256 * 1024;

const statOf = (path: string): Promise<Stats | null> => stat(path).catch(() => null);

/** A value as `git config` writes it: quotes and escapes taken out, and what follows a comment sign. */
function valueOf(raw: string): string {
  let value = "";
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i]!;
    if (char === "\\") value += raw[++i] ?? "";
    else if (char === '"') quoted = !quoted;
    else if (!quoted && (char === "#" || char === ";")) break;
    else value += char;
  }
  return value.trim();
}

/**
 * The URL git fetches `origin` from, by the text of a repository's own config: the first of several, counted from after an
 * empty one (`configuredOrigin`, which asks git). A URL that only an included file sets isn't found.
 */
export function originIn(config: string): string {
  let urls: string[] = [];
  let ofOrigin = false;
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]*)\]/.exec(line);
    if (section) ofOrigin = /^remote\s+"origin"$/.test(section[1]!.trim().replace(/^remote/i, "remote"));
    const url = ofOrigin ? /^\s*(?:\[[^\]]*\]\s*)?url\s*=(.*)$/i.exec(line) : null;
    if (!url) continue;
    const value = valueOf(url[1]!);
    urls = value ? [...urls, value] : [];
  }
  return urls[0] ?? "";
}

async function readEntry(folder: string): Promise<{ git: boolean; repository: string | null }> {
  const dotGit = join(folder, ".git");
  const found = await statOf(dotGit);
  // A linked worktree and a submodule have a file there: in a repository, and no project of their own.
  if (!found?.isDirectory()) return { git: found !== null, repository: null };
  const config = join(dotGit, "config");
  const size = (await statOf(config))?.size ?? Infinity;
  const text = size > MAX_CONFIG_BYTES ? "" : await readFile(config, "utf8").catch(() => "");
  return { git: true, repository: originAddressOf(originIn(text)) };
}

const CLOSED = Promise.resolve({ git: false, repository: null });

/** Whether a folder is in a repository, by its own `.git` or that of a folder above it. */
export function insideRepository(folder: string): boolean {
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return true;
    if (dirname(at) === at) return false;
  }
}

/**
 * The folders of a listing, each with whether it is a git repository and what its `origin` names. One `leaveClosed`
 * names isn't looked in: listing the home folder mustn't make macOS ask about the folders in it.
 */
export async function withRepositories(
  listing: Pick<FsBrowseResult, "path" | "entries">,
  signal?: AbortSignal,
  leaveClosed: (path: string) => boolean = () => false,
): Promise<FsBrowseResult["entries"]> {
  const inside = insideRepository(listing.path);
  const read: FsBrowseResult["entries"] = [];
  for (let i = 0; i < listing.entries.length; i += AT_ONCE) {
    signal?.throwIfAborted();
    const some = listing.entries.slice(i, i + AT_ONCE);
    const found = await Promise.all(
      some.map((entry) => (leaveClosed(entry.fullPath) ? CLOSED : readEntry(entry.fullPath))),
    );
    read.push(...some.map((entry, n) => ({ ...entry, ...found[n]!, git: inside || found[n]!.git })));
  }
  return read;
}
