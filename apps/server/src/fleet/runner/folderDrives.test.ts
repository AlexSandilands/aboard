import { describe, expect, it } from "vitest";
import { driveOf, parseMounts } from "./folderDrives.ts";

const MOUNTS = [
  "36 1 0:31 / / rw,noatime shared:1 - btrfs /dev/nvme0n1p2 rw",
  "37 36 0:32 / /home rw,noatime shared:2 - btrfs /dev/nvme0n1p2 rw",
  "38 36 0:40 / /mnt/work rw shared:3 - nfs4 nas:/export/work rw,vers=4.2",
  "39 36 0:41 / /mnt/media\\040files rw shared:4 - cifs //NAS/media rw",
  "40 36 0:42 / /mnt/box rw shared:5 - fuse.sshfs me@box:/srv rw",
  "41 36 0:43 / /mnt/auto rw shared:6 - autofs systemd-1 rw",
  "42 41 0:44 / /mnt/auto rw shared:7 - nfs4 [fe80::1]:/export rw",
  "43 36 0:45 / /net rw shared:8 - autofs /etc/auto.net rw",
].join("\n");

const on = (platform: NodeJS.Platform, home: string, links: Record<string, string> = {}) => {
  const asked: string[] = [];
  const drive = (folder: string) =>
    driveOf(folder, {
      home,
      platform,
      mounts: () => parseMounts(MOUNTS),
      link: (path) => {
        asked.push(path);
        return links[path] ? Promise.resolve(links[path]) : Promise.reject(new Error("EINVAL"));
      },
    });
  return { drive, asked };
};

describe("the drive a folder is on", () => {
  it("is its server, whichever of its shares it is in, else its mount, and itself on a local disk", async () => {
    const { drive } = on("linux", "/home/me");
    expect(await drive("/mnt/work/app")).toBe("nas");
    expect(await drive("/mnt/media files/a")).toBe("nas");
    expect(await drive("/mnt/box/app")).toBe("box");
    // Mounted by the first look at it: the later of the two is what is there.
    expect(await drive("/mnt/auto/app")).toBe("[fe80::1]");
    expect(await drive("/net/host/app")).toBe("/net");
    expect(await drive("/home/me/app")).toBe("/home/me/app");
    expect(await drive("/mnt/workshop")).toBe("/mnt/workshop");
  });

  it("is found through links on a local disk, and nothing on the drive is asked", async () => {
    const { drive, asked } = on("linux", "/home/me", {
      "/home/me/code": "../../mnt/work/code",
      "/home/me/loop": "loop",
      "/home/me/near": "app",
    });
    expect(await drive("/home/me/code/app")).toBe("nas");
    expect(asked.filter((path) => path.startsWith("/mnt/work"))).toEqual([]);
    expect(await drive("/home/me/near")).toBe("/home/me/near");
    expect(await drive("/home/me/loop")).toBe("/home/me/loop");
  });

  it("isn't looked for when what is mounted isn't known, as a link may be on a drive that is silent", async () => {
    const asked: string[] = [];
    const link = (path: string) => (asked.push(path), Promise.resolve("elsewhere"));
    expect(await driveOf("/mnt/work/app", { home: "/home/me", platform: "linux", mounts: () => [], link })).toBe(
      "/mnt/work/app",
    );
    expect(asked).toEqual([]);
  });

  it("is a letter or a server on Windows, but for the home folder's drive, and says nothing on a Mac", async () => {
    const { drive } = on("win32", "C:\\Users\\me");
    expect(await drive("Z:\\work\\app")).toBe("z:\\");
    expect(await drive("\\\\NAS\\work\\app")).toBe("\\\\nas");
    expect(await drive("\\\\nas\\media\\a")).toBe("\\\\nas");
    expect(await drive("c:\\code\\app")).toBe("c:\\code\\app");
    expect(await on("darwin", "/Users/me").drive("/opt/app")).toBe("/opt/app");
  });
});
