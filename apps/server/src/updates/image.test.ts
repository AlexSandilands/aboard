import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND, SERVER_LAUNCHER_NAME, serverReleaseName } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardSummary } from "../boards/types.ts";
import type * as durableFile from "../durableFile.ts";
import { takeDataFolder } from "../dataFolder.ts";
import { COPY_FOLDER, noteTakenUp } from "./copy.ts";
import { createImageLauncher, createImageUpdate, imageInstallRoot, imageUpdateUnderWay } from "./image.ts";
import { IMAGE_LEVEL_FILE } from "./imageLevel.ts";
import { updateFiles } from "./mark.ts";

// A stop at any moment, as in service.test.ts: one of the steps that have to be on the disk doesn't return.
const power = vi.hoisted(() => ({ left: Infinity, cut: "before" as "before" | "after", full: false }));
class PowerCut extends Error {}
vi.hoisted(() => vi.resetModules());
vi.mock("../durableFile.ts", async (original) => {
  const real = await original<typeof durableFile>();
  const until =
    <A extends unknown[]>(work: (...args: A) => void) =>
    (...args: A): void => {
      power.left -= 1;
      if (power.left < 0 || (power.left === 0 && power.cut === "before")) throw new PowerCut();
      work(...args);
      if (power.left === 0) throw new PowerCut();
    };
  return {
    ...real,
    flush: until(real.flush),
    writeDurably: until((path: string, text: string) => {
      if (power.full) throw new Error("ENOSPC: no space left on device");
      real.writeDurably(path, text);
    }),
    removeDurably: until(real.removeDurably),
  };
});

const dirs: string[] = [];
afterEach(() => {
  Object.assign(power, { left: Infinity, full: false });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const OLD = "1.0.0";
const NEW = "1.1.0";
const nameOf = (version: string) => serverReleaseName(version, "linux-x64");
const quiet = { warn() {} };

function database(path: string, sql: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const db = new DatabaseSync(path);
  // In one go and without waiting for the disk, which on Windows took most of the time of the tests that make hundreds.
  db.exec(`PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY; BEGIN; ${sql}; COMMIT`);
  db.close();
}

const board = (id: string, name: string, error: string | null = null) => ({ id, name, error }) as BoardSummary;
const BOARDS = [board("one", "One"), board("two", "Two")];

/** A volume with two boards whose data say `old`, and the releases in `releases` on it. */
function volume(releases: string[] = [NEW], current: string | null = null) {
  const dataDir = mkdtempSync(join(tmpdir(), `${BRAND.id}-image-update-`));
  dirs.push(dataDir);
  const root = imageInstallRoot(dataDir);
  const put = (version: string, level: number | null = 1) => {
    const folder = join(root, "releases", nameOf(version));
    for (const sub of ["bin", "lib"]) mkdirSync(join(folder, sub), { recursive: true });
    writeFileSync(join(folder, "bin", SERVER_LAUNCHER_NAME), "");
    writeFileSync(join(folder, "lib", "server.mjs"), "");
    writeFileSync(join(folder, "VERSION"), `${version}\n`);
    if (level !== null) writeFileSync(join(folder, IMAGE_LEVEL_FILE), `${level}\n`);
    return folder;
  };
  for (const version of releases) put(version);
  if (current) symlinkSync(join("releases", nameOf(current)), join(root, "current"));

  const table = "CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('old');";
  database(
    join(dataDir, "server.sqlite"),
    `${table} CREATE TABLE boards (id TEXT, name TEXT, is_first INTEGER, archived_at TEXT, created_at TEXT);
     INSERT INTO boards VALUES ('one', 'One', 1, NULL, '1'), ('two', 'Two', 0, NULL, '2')`,
  );
  const paths = ["data.sqlite", join("boards", "two", "data.sqlite")].map((path) => join(dataDir, path));
  for (const path of paths) database(path, table);
  paths.push(join(dataDir, "server.sqlite"));

  const deps = { dataDir, log: quiet, freeAt: () => Infinity };
  return {
    dataDir,
    root,
    paths,
    put,
    files: updateFiles(root),
    /** The entry point of an image of that version. */
    image: (version: string, level = 1) => createImageLauncher({ ...deps, version, level }),
    server: (version: string, level = 1) => createImageUpdate({ ...deps, version, level }),
    current: () => {
      try {
        return basename(readlinkSync(join(root, "current")));
      } catch {
        return null;
      }
    },
    releases: () => (existsSync(join(root, "releases")) ? readdirSync(join(root, "releases")).toSorted() : []),
    data: () => [
      ...new Set(
        paths.map((path) => {
          const db = new DatabaseSync(path);
          try {
            return (db.prepare("SELECT v FROM t").get() as { v: string }).v;
          } finally {
            db.close();
          }
        }),
      ),
    ],
    write: (v: string) => {
      for (const path of paths) database(path, `UPDATE t SET v = '${v}'`);
    },
  };
}
type Volume = ReturnType<typeof volume>;

/** Starts the container until a server stays up, as the entry point does; returns its version. */
async function boot(v: Volume, works: boolean, image = OLD): Promise<string> {
  for (let starts = 0; starts < 12; starts++) {
    const launcher = v.image(image);
    const state = await launcher.settle();
    const { version } = launcher.pick();
    if (state === "none") return version;
    if (!launcher.countStart()) continue;
    const server = v.server(version);
    expect(server.onTrial()).toBe(true);
    // What it makes of the data as it opens it, whether or not it works.
    v.write("new");
    if (works) {
      server.checkBoards(BOARDS);
      server.succeeded();
    } else server.didntStart("it broke");
    expect(launcher.onTrial()).toBe(!works);
    if (works) return version;
  }
  throw new Error("it never stays up");
}

describe("which server the image starts", () => {
  const picked = (v: Volume, image: string, level = 1) => v.image(image, level).pick();

  it("is its own without a release on the volume, and without anything there", () => {
    const v = volume([]);
    expect(picked(v, OLD)).toEqual({ version: OLD, path: null });
    expect(existsSync(v.root)).toBe(false);
  });

  it("is the volume's release when that is newer, also after a redeploy at an older tag", () => {
    const v = volume([NEW], NEW);
    for (const image of ["0.9.0", OLD, "1.1.0-rc.2"]) {
      expect(picked(v, image)).toEqual({
        version: NEW,
        path: join(v.root, "releases", nameOf(NEW), "lib", "server.mjs"),
      });
    }
    expect(v.current()).toBe(nameOf(NEW));
  });

  it.each([NEW, "1.2.0", "2.0.0-rc.1"])("is the image's own at %s, which removes the release", (image) => {
    const v = volume([OLD, NEW], NEW);
    expect(picked(v, image)).toEqual({ version: image, path: null });
    expect([v.current(), v.releases()]).toEqual([null, []]);
  });

  it("keeps a release that was only downloaded, while it is newer", () => {
    const v = volume([OLD, NEW]);
    expect(picked(v, OLD).path).toBeNull();
    expect(v.releases()).toEqual([nameOf(NEW)]);
  });

  it("is none when the release on the volume needs a newer image, or isn't whole", () => {
    const v = volume([NEW], NEW);
    v.put(NEW, 2);
    expect(() => picked(v, OLD)).toThrow(/1\.1\.0 needs a newer image .*Set the image's tag to 1\.1\.0 or newer/);
    expect(picked(v, OLD, 2).version).toBe(NEW);
    rmSync(join(v.put(NEW), "lib", "server.mjs"));
    expect(() => picked(v, OLD)).toThrow(/1\.1\.0 isn't whole on the volume.*Set the image's tag to 1\.1\.0 or newer/);
    rmSync(join(v.root, "releases"), { recursive: true });
    expect(() => picked(v, OLD)).toThrow("isn't whole");
    // What it says to do helps.
    expect(picked(v, NEW)).toEqual({ version: NEW, path: null });
  });

  it("is none when the data is a newer version's than the image, with no release for it", () => {
    const v = volume([]);
    database(
      join(v.dataDir, "boards", "two", "data.sqlite"),
      "CREATE TABLE migrations (name TEXT); INSERT INTO migrations VALUES ('999_later.sql')",
    );
    expect(() => picked(v, OLD)).toThrow(/was last used by a newer version.*Set the image's tag/);
    // A board that can't be read says nothing of that: the server opens the others.
    rmSync(join(v.dataDir, "boards"), { recursive: true });
    writeFileSync(join(v.dataDir, "data.sqlite"), "not a database, and long enough to be read as one".repeat(20));
    expect(picked(v, OLD).version).toBe(OLD);
  });
});

describe("an update of the image's Cortex", { timeout: 60_000 }, () => {
  it("copies the data, starts the release and is done once every board opened", async () => {
    const v = volume();
    expect(imageUpdateUnderWay(v.dataDir)).toBe(false);
    v.server(OLD).ask(NEW, BOARDS);
    expect(imageUpdateUnderWay(v.dataDir)).toBe(true);
    // Nothing has changed until the container starts again.
    expect([v.current(), v.data()]).toEqual([null, ["old"]]);
    expect(await boot(v, true)).toBe(NEW);
    expect([v.current(), v.data()]).toEqual([nameOf(NEW), ["new"]]);
    expect(v.server(NEW).outcome()).toMatchObject({ result: "done", from: OLD, to: NEW, told: true });
    expect(v.server(NEW).onTrial()).toBe(false);
    expect(await boot(v, true)).toBe(NEW);
  });

  // Windows can't move a link to a folder over another one, as this switch does. The image is always Linux.
  it.skipIf(process.platform === "win32")(
    "goes from a release to the next one, and keeps the one before for the way back",
    async () => {
      const v = volume([NEW, "1.2.0"], NEW);
      v.server(NEW).ask("1.2.0", BOARDS);
      expect(await v.image(OLD).settle()).toBe("try");
      expect([v.current(), v.releases()]).toEqual([nameOf("1.2.0"), [nameOf(NEW), nameOf("1.2.0")]]);
      expect(await boot(v, false)).toBe(NEW);
      expect([v.current(), v.releases(), v.data()]).toEqual([nameOf(NEW), [nameOf(NEW)], ["old"]]);

      v.put("1.2.0");
      v.server(NEW).ask("1.2.0", BOARDS);
      expect(await boot(v, true)).toBe("1.2.0");
      expect([v.current(), v.data()]).toEqual([nameOf("1.2.0"), ["new"]]);
    },
  );

  it("brings the image's own version and the data back after three tries, and says why", async () => {
    const v = volume();
    // What Litestream keeps beside each database is about the data the new version made.
    const state = join(v.dataDir, "boards", "two", ".data.sqlite-litestream");
    mkdirSync(state);
    v.server(OLD).ask(NEW, BOARDS);
    expect(await boot(v, false)).toBe(OLD);
    expect([v.current(), v.releases(), v.data()]).toEqual([null, [], ["old"]]);
    expect(existsSync(state)).toBe(false);
    expect(existsSync(join(v.dataDir, COPY_FOLDER))).toBe(false);
    expect(v.server(OLD).outcome()).toMatchObject({ result: "failed", why: "it broke", cameBack: true, told: false });
  });

  it("is on trial from the switch until it is decided, and not as it asks for the next update", async () => {
    const v = volume([NEW, "1.2.0"]);
    v.server(OLD).ask(NEW, BOARDS);
    const launcher = v.image(OLD);
    expect(launcher.onTrial()).toBe(false);
    expect(await launcher.settle()).toBe("try");
    launcher.countStart();
    expect(launcher.onTrial()).toBe(true);
    v.server(NEW).succeeded();
    expect(launcher.onTrial()).toBe(false);
    // The entry point is still above it, and leaves with it, for the host to start the container again.
    v.put("1.2.0");
    v.server(NEW).ask("1.2.0", BOARDS);
    expect([launcher.onTrial(), imageUpdateUnderWay(v.dataDir)]).toEqual([false, true]);
  });

  it("counts the starts of one that says nothing", async () => {
    const v = volume();
    v.server(OLD).ask(NEW, BOARDS);
    for (let n = 0; n < 3; n++) {
      const launcher = v.image(OLD);
      expect(await launcher.settle()).toBe("try");
      launcher.countStart();
    }
    expect(await v.image(OLD).settle()).toBe("none");
    expect(v.server(OLD).outcome()!.why).toBe("1.1.0 ended 3 times while it was starting");
  });

  it.each([
    { works: true, cut: "before" },
    { works: true, cut: "after" },
    { works: false, cut: "before" },
    { works: false, cut: "after" },
  ] as const)(
    "ends in one version with its own data, wherever it is stopped (it works: $works, $cut a write)",
    async ({ works, cut }) => {
      let stops = 0;
      for (let at = 1, stopped = true; stopped; at++) {
        const v = volume();
        v.server(OLD).ask(NEW, BOARDS);
        Object.assign(power, { left: at, cut });
        stopped = await boot(v, works).then(
          () => false,
          (error: unknown) => {
            if (!(error instanceof PowerCut)) throw error;
            return true;
          },
        );
        power.left = Infinity;
        if (stopped) stops++;
        // Cut short while it copied, it stays on the old one.
        const version = await boot(v, works);
        expect([at, version, v.data()]).toEqual([at, version, [version === NEW ? "new" : "old"]]);
        expect(imageUpdateUnderWay(v.dataDir)).toBe(false);
        expect(v.current()).toBe(version === NEW ? nameOf(NEW) : null);
        expect(works ? [OLD, NEW] : [OLD]).toContain(version);
        rmSync(v.dataDir, { recursive: true });
      }
      expect(stops).toBeGreaterThan(10);
    },
  );

  it("comes back when a full disk keeps a try from being counted, as it would go on for ever", async () => {
    const v = volume();
    v.server(OLD).ask(NEW, BOARDS);
    const launcher = v.image(OLD);
    expect(await launcher.settle()).toBe("try");
    v.write("new");
    power.full = true;
    // Why it didn't start can't be kept either, which stops nothing.
    expect(() => launcher.didntStart("it broke")).not.toThrow();
    expect(launcher.countStart()).toBe(false);
    expect([launcher.onTrial(), await launcher.settle(), launcher.pick().version]).toEqual([false, "none", OLD]);
    expect([v.current(), v.data()]).toEqual([null, ["old"]]);
    power.full = false;

    // The same for one whose count is gone.
    v.put(NEW);
    v.server(OLD).ask(NEW, BOARDS);
    expect(await v.image(OLD).settle()).toBe("try");
    v.write("new");
    rmSync(join(v.root, "update", "trial"));
    power.full = true;
    expect(await v.image(OLD).settle()).toBe("none");
    expect([v.current(), v.data()]).toEqual([null, ["old"]]);
  });

  it.each(["before", "after"] as const)(
    "goes on going back from a full disk, wherever that was cut short, also once there is room again (%s a write)",
    async (cut) => {
      let stops = 0;
      for (let at = 1, stopped = true; stopped; at++) {
        const v = volume();
        v.server(OLD).ask(NEW, BOARDS);
        const launcher = v.image(OLD);
        expect(await launcher.settle()).toBe("try");
        v.write("new");
        Object.assign(power, { left: at, cut, full: true });
        try {
          launcher.countStart();
          stopped = false;
        } catch (error) {
          if (!(error instanceof PowerCut)) throw error;
          stops++;
        }
        Object.assign(power, { left: Infinity, full: false });
        expect([at, await boot(v, false), v.data(), v.current()]).toEqual([at, OLD, ["old"], null]);
        rmSync(v.dataDir, { recursive: true });
      }
      expect(stops).toBeGreaterThan(5);
    },
  );

  it("changes nothing when the data can't be copied", async () => {
    const v = volume();
    v.server(OLD).ask(NEW, BOARDS);
    const letGo = takeDataFolder(v.dataDir);
    expect(await v.image(OLD).settle()).toBe("none");
    letGo();
    expect(v.image(OLD).pick().path).toBeNull();
    expect(v.server(OLD).outcome()).toMatchObject({ result: "failed", cameBack: false });
    expect(v.data()).toEqual(["old"]);
  });

  it("is over when its image is set to that version or a newer one meanwhile, whatever stage it was at", async () => {
    const asked = volume();
    asked.server(OLD).ask(NEW, BOARDS);
    expect(await boot(asked, true, NEW)).toBe(NEW);
    expect([asked.current(), asked.releases()]).toEqual([null, []]);

    const trying = volume();
    trying.server(OLD).ask(NEW, BOARDS);
    expect(await trying.image(OLD).settle()).toBe("try");
    expect(await boot(trying, true, "1.2.0")).toBe("1.2.0");
    expect(trying.current()).toBeNull();
  });

  it("goes back when the image it is started with can't run the release any more", async () => {
    const v = volume();
    v.put(NEW, 2);
    v.server(OLD, 2).ask(NEW, BOARDS);
    expect(await v.image(OLD, 1).settle()).toBe("none");
    expect(v.server(OLD).outcome()).toMatchObject({ cameBack: false, why: expect.stringContaining("newer image") });

    v.put(NEW, 2);
    v.server(OLD, 2).ask(NEW, BOARDS);
    expect(await v.image(OLD, 2).settle()).toBe("try");
    v.write("new");
    expect(await v.image(OLD, 1).settle()).toBe("none");
    expect(v.server(OLD).outcome()).toMatchObject({ cameBack: true, why: expect.stringContaining("newer image") });
    expect(v.data()).toEqual(["old"]);
  });

  it("finds its copy when the volume is mounted at another path since", async () => {
    const v = volume();
    v.server(OLD).ask(NEW, BOARDS);
    expect(await v.image(OLD).settle()).toBe("try");
    v.write("new");
    const mark = v.files.mark()!;
    v.files.setMark({ ...mark, homes: ["/elsewhere"], stage: "back", why: "it broke" });
    expect(await v.image(OLD).settle()).toBe("none");
    expect(v.data()).toEqual(["old"]);
  });

  it("puts nothing back once another server had the data", async () => {
    const v = volume();
    v.server(OLD).ask(NEW, BOARDS);
    expect(await v.image(OLD).settle()).toBe("try");
    noteTakenUp(v.dataDir);
    v.write("theirs");
    expect(await v.image(OLD).settle()).toBe("none");
    expect([v.data(), v.image(OLD).pick().version]).toEqual([["theirs"], NEW]);
  });

  it("goes on without an update whose mark can't be read", async () => {
    const v = volume();
    mkdirSync(join(v.root, "update"));
    writeFileSync(join(v.root, "update", "mark.json"), "{");
    expect(v.server(OLD).onTrial()).toBe(false);
    expect(await v.image(OLD).settle()).toBe("none");
    expect(imageUpdateUnderWay(v.dataDir)).toBe(false);
  });

  it("asks for the room of a release without its Node, and of the copy", () => {
    const v = volume([]);
    const MB = 1024 ** 2;
    const update = createImageUpdate({
      dataDir: v.dataDir,
      level: 1,
      freeAt: () => MB,
    });
    const [short] = update.shortOfRoom(nameOf(NEW));
    expect(short).toMatchObject({ free: MB });
    expect(short!.needed).toBeGreaterThan(150 * MB);
    expect(short!.needed).toBeLessThan(152 * MB);
    v.put(NEW);
    expect(update.shortOfRoom(nameOf(NEW))).toEqual([]);
  });

  it("goes on, and back, when its volume moves to a computer of another kind", async () => {
    const real = process.arch;
    const on = (arch: string) => Object.defineProperty(process, "arch", { value: arch });
    try {
      for (const [from, to] of [
        ["x64", "arm64"],
        ["arm64", "x64"],
      ] as const) {
        on(from);
        const updated = volume();
        updated.server(OLD).ask(NEW, BOARDS);
        expect(await boot(updated, true)).toBe(NEW);
        on(to);
        expect(updated.image(OLD).pick().version).toBe(NEW);

        const v = volume();
        v.server(OLD).ask(NEW, BOARDS);
        expect(await v.image(OLD).settle()).toBe("try");
        on(from);
        expect(v.server(NEW).onTrial()).toBe(true);
        expect(await boot(v, false)).toBe(OLD);
        expect([v.current(), v.data()]).toEqual([null, ["old"]]);
      }
    } finally {
      on(real);
    }
  });
});
