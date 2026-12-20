import { closeSync, lstatSync, openSync, readdirSync, readSync, statSync, unlinkSync, constants } from "node:fs";
import { join } from "node:path";
import {
  type MachineReadinessItem,
  type RepairT3AntigravityLinkInput,
  T3_ANTIGRAVITY_LINKS,
  T3_LINKS_ITEM,
  T3AntigravityProfile,
  type T3AntigravityBrokenLink,
  type T3AntigravityLink,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";

// T3 Code runs Antigravity with a private GEMINI_HOME per profile and links the user's skill folders from ~/.gemini into
// it on each launch. A regular file at a link path (a Cygwin-style `IntxLNK` placeholder, say) makes that fail on every
// launch with only a logged warning (t3code #45309), so the board's skills never reach Antigravity threads in T3. The
// runner finds such files for its readiness on the board's card and, when the user picks Repair there, deletes them;
// T3 makes the link on its next Antigravity launch.
//
// The profile holds Antigravity's sign-in, so this is kept narrow: only the fixed link paths are looked at, with lstat,
// and only a regular file's first bytes are read (for the placeholder magic). Folders, links and anything else in the
// profile are never opened, changed or deleted, and the board never makes the link itself.
// See docs/features/agent-sessions.md#antigravity-in-t3-code.

/** What Cygwin and MSYS write in place of a symlink they couldn't make. */
const INTXLNK = Buffer.from("IntxLNK\x01", "latin1");

/** What sits at a link path in a profile. Only `placeholder` and `file` are ever repaired. */
export type T3LinkState = "missing" | "symlink" | "folder" | "placeholder" | "file" | "other";

/** Where T3 Code keeps its Antigravity profiles. */
export const t3AntigravityProfilesDir = (t3Home: string): string =>
  join(t3Home, "userdata", "providers", "antigravity");

const lstatOf = (path: string) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

/** Whether a regular file starts with the `IntxLNK` magic. Opened without following links, read 8 bytes. */
const isPlaceholder = (path: string): boolean => {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const head = Buffer.alloc(INTXLNK.length);
    const read = readSync(fd, head, 0, head.length, 0);
    return read === INTXLNK.length && head.equals(INTXLNK);
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
};

/** What sits at `path`, from lstat (and a regular file's first bytes). */
export function t3LinkState(path: string): T3LinkState {
  const stat = lstatOf(path);
  if (!stat) return "missing";
  if (stat.isSymbolicLink()) return "symlink";
  if (stat.isDirectory()) return "folder";
  if (stat.isFile()) return isPlaceholder(path) ? "placeholder" : "file";
  return "other";
}

/** Whether what a link points at exists, following links as T3 does: when it doesn't, T3 rightly skips the link. */
const targetExists = (userHome: string, link: T3AntigravityLink): boolean => {
  try {
    statSync(join(userHome, ".gemini", link));
    return true;
  } catch {
    return false;
  }
};

/** The profile folders: real folders named like T3's profile hashes. */
const profilesIn = (dir: string): string[] => {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => T3AntigravityProfile.safeParse(name).success && lstatOf(join(dir, name))?.isDirectory())
    .sort();
};

/** One link path's problem, or null: a regular file at it while its target exists. */
const brokenAt = (
  profileDir: string,
  profile: string,
  link: T3AntigravityLink,
  userHome: string,
): T3AntigravityBrokenLink | null => {
  const state = t3LinkState(join(profileDir, link));
  if (state !== "placeholder" && state !== "file") return null;
  if (!targetExists(userHome, link)) return null;
  return { profile, path: link, kind: state };
};

/** Every broken link in T3 Code's Antigravity profiles. None when T3 Code has no Antigravity profile here. */
export function findT3AntigravityBrokenLinks(t3Home: string, userHome: string): T3AntigravityBrokenLink[] {
  const dir = t3AntigravityProfilesDir(t3Home);
  return profilesIn(dir).flatMap((profile) =>
    T3_ANTIGRAVITY_LINKS.flatMap((link) => brokenAt(join(dir, profile), profile, link, userHome) ?? []),
  );
}

/**
 * Deletes the regular file at one link path of one profile, after checking again that it is one and that its target
 * exists; refuses anything else. Resolves to the broken links left.
 */
export function repairT3AntigravityLink(
  t3Home: string,
  userHome: string,
  input: RepairT3AntigravityLinkInput,
): T3AntigravityBrokenLink[] {
  const dir = t3AntigravityProfilesDir(t3Home);
  // The input schema already limits both to a hash and the fixed list; this keeps the path inside the profiles folder
  // even if it is called without it.
  if (!T3AntigravityProfile.safeParse(input.profile).success || !T3_ANTIGRAVITY_LINKS.includes(input.path)) {
    throw new AppError("VALIDATION", "Not a link T3 Code makes in an Antigravity profile");
  }
  if (!profilesIn(dir).includes(input.profile)) {
    throw new AppError("NOT_FOUND", `T3 Code has no Antigravity profile ${input.profile}`);
  }
  const broken = brokenAt(join(dir, input.profile), input.profile, input.path, userHome);
  if (!broken) {
    throw new AppError(
      "VALIDATION",
      `${input.path} in that profile isn't a stray file blocking T3 Code's link, so it was left alone`,
    );
  }
  unlinkSync(join(dir, input.profile, input.path));
  return findT3AntigravityBrokenLinks(t3Home, userHome);
}

/**
 * Deletes every stray file at a link path (each checked again as `repairT3AntigravityLink` does): the board's Repair.
 * One that changed meanwhile (T3 made the link, the user removed it) is left alone. Answers what it deleted and what is
 * still broken.
 */
export function repairT3AntigravityLinks(
  t3Home: string,
  userHome: string,
): { repaired: T3AntigravityBrokenLink[]; left: T3AntigravityBrokenLink[] } {
  const repaired: T3AntigravityBrokenLink[] = [];
  for (const link of findT3AntigravityBrokenLinks(t3Home, userHome)) {
    try {
      repairT3AntigravityLink(t3Home, userHome, link);
      repaired.push(link);
    } catch {
      // No longer a stray file: nothing to delete.
    }
  }
  return { repaired, left: findT3AntigravityBrokenLinks(t3Home, userHome) };
}

const linkPathWords = (paths: readonly T3AntigravityLink[]) =>
  [...new Set(paths)].map((path) => `~/.gemini/${path}`).join(" and ");

/**
 * The runner's readiness item for the links, read at each status (a few lstats, so a repair shows at once): `failing`
 * while a stray file blocks one, `ok` otherwise. Null where T3 Code has no Antigravity profile here: nothing to check.
 */
export function t3LinksReadinessItem(t3Home: string, userHome: string): MachineReadinessItem | null {
  if (profilesIn(t3AntigravityProfilesDir(t3Home)).length === 0) return null;
  const broken = findT3AntigravityBrokenLinks(t3Home, userHome);
  const item = { id: T3_LINKS_ITEM, group: "t3", fix: null } as const;
  if (broken.length === 0) return { ...item, state: "ok", detail: null };
  const profiles = new Set(broken.map((b) => b.profile)).size;
  return {
    ...item,
    state: "failing",
    detail:
      `T3 Code's Antigravity skill links are broken: a stray file sits where it links ${linkPathWords(broken.map((b) => b.path))}` +
      `${profiles > 1 ? ` in ${profiles} profiles` : ""}, so the board's skills don't reach Antigravity threads in T3 Code. ` +
      "Repair deletes it; T3 Code makes the link on its next Antigravity launch.",
  };
}
