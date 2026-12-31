import { readFileSync } from "node:fs";
import { readlink } from "node:fs/promises";
import { posix, win32 } from "node:path";

// Which drive a folder is on, found without asking that drive, which may never answer
// (docs/features/fleet.md#a-folder-that-doesnt-answer): two folders of one dead drive are one thing to wait for.

export interface Mount {
  at: string;
  /** What is waited for when it doesn't answer: the server it comes from, else the mount itself; null for a local disk. */
  drive: string | null;
}

/** What the system's own disks are mounted from, beside a device. */
const LOCAL_TYPES = new Set(["overlay", "tmpfs", "zfs"]);

/** The server in `//nas/share`, `nas:/export`, `me@nas:/home` or `[fe80::1]:/export`; null for a source that names none. */
const serverOf = (source: string): string | null =>
  (/^\/\/([^/]+)/.exec(source) ?? /^(?:[^@/]*@)?(\[[^\]]+\]|[^:/]+):/.exec(source))?.[1]?.toLowerCase() ?? null;

/** Linux's list of what is mounted (`/proc/self/mountinfo`), the later of two at one place last. */
export function parseMounts(mountinfo: string): Mount[] {
  // A space, a tab, a line end and a backslash are written as octal.
  const plain = (text: string) =>
    text.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));
  return mountinfo.split("\n").flatMap((line) => {
    const [place = "", origin = ""] = line.split(" - ");
    const at = place.split(" ")[4];
    const [type = "", source = ""] = origin.split(" ");
    if (!at) return [];
    const local = at === "/" || source.startsWith("/dev/") || LOCAL_TYPES.has(type);
    return [{ at: plain(at), drive: local ? null : (serverOf(plain(source)) ?? plain(at)) }];
  });
}

const mountOf = (path: string, mounts: readonly Mount[]): Mount | null => {
  let best: Mount | null = null;
  for (const mount of mounts) {
    const holds = mount.at === "/" || path === mount.at || path.startsWith(`${mount.at}/`);
    if (holds && (!best || mount.at.length >= best.at.length)) best = mount;
  }
  return best;
};

/** As many links as Linux itself follows. */
const MAX_LINKS = 40;

/** None when the list can't be read. */
const readMounts = (): Mount[] => {
  try {
    // The kernel's own list: reading it asks no drive.
    return parseMounts(readFileSync("/proc/self/mountinfo", "utf8"));
  } catch {
    return [];
  }
};

/**
 * What to wait for beside `folder`: the network drive it is on, else the folder itself. Links are followed one part at a
 * time, only while they are on a local disk, and not at all when what is mounted isn't known. Even so a link may never
 * answer (a disk over the network that Linux shows as its own), so whoever asks bounds the wait. On Windows a drive letter or a server, but for the home folder's own drive.
 */
export async function driveOf(
  folder: string,
  {
    home,
    platform,
    mounts = readMounts,
    link = (path) => readlink(path),
  }: { home: string; platform: NodeJS.Platform; mounts?: () => Mount[]; link?: (path: string) => Promise<string> },
): Promise<string> {
  if (platform === "win32") {
    const root = (path: string) => win32.parse(win32.resolve(path)).root.toLowerCase();
    const drive = root(folder);
    if (drive === root(home)) return folder;
    return /^\\\\[^\\]+/.exec(drive)?.[0] ?? drive;
  }
  if (platform !== "linux") return folder;
  const all = mounts();
  if (all.length === 0) return folder;
  let path = posix.resolve(folder);
  for (let links = 0; links < MAX_LINKS; links++) {
    const parts = path.split("/").filter(Boolean);
    let at = "/";
    let next: string | null = null;
    for (const [i, part] of parts.entries()) {
      at = posix.join(at, part);
      const drive = mountOf(at, all)?.drive ?? null;
      if (drive !== null) return drive;
      const target = await link(at).catch(() => null);
      if (target === null) continue;
      next = posix.resolve(posix.dirname(at), target, ...parts.slice(i + 1));
      break;
    }
    if (next === null) return folder;
    path = next;
  }
  return folder;
}
