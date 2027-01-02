import { existsSync, type Stats } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { originAddressOf, type FsBrowseResult } from "@repo/contracts";
import { byName, type FolderListing } from "../../fs.ts";
import { inTurn, NO_ANSWER, type InTurn } from "./folderReads.ts";

// Which of the folders in a listing are git repositories, for a picker that shows them all. Read from their files: a home
// folder can have hundreds, and a git process for each would take longer than whoever waits for the list.

/** How long the folders of a listing are looked in: with the folder's own opening, short of what the board waits. */
const LOOK_MS = 3_000;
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

/** Whether a folder is in a repository, by its own `.git` or that of a folder above it. */
export function insideRepository(folder: string): boolean {
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return true;
    if (dirname(at) === at) return false;
  }
}

/** Where a symbolic link leads, when that is a folder. */
async function folderBehind(link: string): Promise<string | null> {
  if (!(await statOf(link))?.isDirectory()) return null;
  return realpath(link).catch(() => null);
}

/**
 * The folders of a listing, its links to folders among them, each with whether it is a git repository and what its
 * `origin` names. One `leaveClosed` names isn't looked in: listing the home folder mustn't make macOS ask about the folders
 * in it. Nobody chose the folders looked in here, so they are read one at a time and only until `ms` is over: the rest are
 * listed without it. The links come last, as they are what may lead to a drive that doesn't answer; one that can't be
 * followed in time is left out.
 */
export async function withRepositories(
  listing: Pick<FolderListing, "path" | "entries" | "links">,
  {
    signal,
    leaveClosed = () => false,
    turn = inTurn,
    ms = LOOK_MS,
  }: { signal?: AbortSignal; leaveClosed?: (path: string) => boolean; turn?: InTurn; ms?: number } = {},
): Promise<FsBrowseResult["entries"]> {
  const inside = insideRepository(listing.path);
  const deadline = Date.now() + ms;
  // Once one isn't answered in time nothing more is asked: each would wait on the stuck one again.
  let over = false;
  const look = async <T>(folder: string, read: () => Promise<T>): Promise<T | typeof NO_ANSWER> => {
    signal?.throwIfAborted();
    if (over || Date.now() > deadline) return NO_ANSWER;
    const found = await turn(read, deadline, folder);
    over = found === NO_ANSWER;
    return found;
  };
  const read: FsBrowseResult["entries"] = [];
  const add = async (entry: FsBrowseResult["entries"][number], real: string) => {
    const found = leaveClosed(real) ? NO_ANSWER : await look(entry.fullPath, () => readEntry(entry.fullPath));
    read.push(
      found === NO_ANSWER
        ? { ...entry, repository: null, git: inside }
        : { ...entry, ...found, git: inside || found.git },
    );
  };
  for (const entry of listing.entries) await add(entry, entry.fullPath);
  for (const link of listing.links) {
    const real = await look(link.fullPath, () => folderBehind(link.fullPath));
    if (real !== null && real !== NO_ANSWER) await add(link, real);
  }
  return read.sort(byName);
}
