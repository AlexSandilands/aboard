import {
  appendFileSync,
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
import { BRAND, SERVER_LAUNCHER_NAME, brandEnv, serverReleaseName } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardSummary } from "../boards/types.ts";
import type * as durableFile from "../durableFile.ts";
import { releaseInstall } from "../releaseInstall.ts";
import { dataFolderInUse, takeDataFolder } from "../dataFolder.ts";
import { COPY_FOLDER, noteTakenUp } from "./copy.ts";
import { updateFiles, updateLine } from "./mark.ts";
import { createServiceUpdate } from "./service.ts";
import { TRIAL_FILE, TRIAL_START, TRIAL_STARTS } from "./trial.ts";

// A power cut: everything the update does that has to be on the disk goes through these, and one of them doesn't return.
const power = vi.hoisted(() => ({ left: Infinity, cut: "before" as "before" | "after", full: false }));
class PowerCut extends Error {}
// Test files share one module graph, where another may have loaded these with the real one.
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
  power.left = Infinity;
  power.full = false;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const OLD = "1.0.0";
const NEW = "1.1.0";
const nameOf = (version: string) => serverReleaseName(version, "linux-x64");

function database(path: string, sql: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
}

/** An install on `OLD` with `NEW` downloaded, and a Cortex with two boards and its runner, whose data say `old`. */
function installed() {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-service-update-`));
  dirs.push(dir);
  const root = join(dir, "share");
  for (const version of [OLD, NEW]) {
    const bin = join(root, "releases", nameOf(version), "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, SERVER_LAUNCHER_NAME), "#!/bin/sh\n", { mode: 0o755 });
  }
  symlinkSync(join("releases", nameOf(OLD)), join(root, "current"));
  const homes = { cortex: join(dir, "cortex"), runner: join(dir, "runner") };
  const table = "CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('old');";
  database(
    join(homes.cortex, "server.sqlite"),
    `${table} CREATE TABLE boards (id TEXT, name TEXT, is_first INTEGER, archived_at TEXT, created_at TEXT);
     INSERT INTO boards VALUES ('one', 'One', 1, NULL, '1'), ('two', 'Two', 0, NULL, '2')`,
  );
  const paths = [
    join(homes.cortex, "data.sqlite"),
    join(homes.cortex, "boards", "two", "data.sqlite"),
    join(homes.runner, "data.sqlite"),
  ];
  for (const path of paths) database(path, table);
  paths.push(join(homes.cortex, "server.sqlite"));

  const install = releaseInstall({
    env: { [brandEnv("LAUNCHER")]: join(root, "current", "bin", SERVER_LAUNCHER_NAME), [brandEnv("SERVICE")]: "1" },
    platform: "linux",
    arch: "x64",
    log: { warn() {} },
  })!;
  const current = () => basename(readlinkSync(join(root, "current")));
  const as = (version: string) =>
    createServiceUpdate({ install, homes: () => homes, version, log: { warn() {} }, freeAt: () => Infinity });
  const data = () =>
    paths.map((path) => {
      const db = new DatabaseSync(path);
      try {
        return (db.prepare("SELECT v FROM t").get() as { v: string }).v;
      } finally {
        db.close();
      }
    });
  const write = (v: string) => {
    for (const path of paths) database(path, `UPDATE t SET v = '${v}'`);
  };
  return { root, homes, install, current, as, data, write, files: updateFiles(root) };
}
type Installed = ReturnType<typeof installed>;

const board = (id: string, name: string, error: string | null = null) => ({ id, name, error }) as BoardSummary;
const BOARDS = [board("one", "One"), board("two", "Two")];

/** The old version's part of an update, up to the restart. */
async function upToRestart(s: Installed): Promise<void> {
  const old = s.as(OLD);
  old.begin(NEW, BOARDS);
  await old.copyAndSwitch(BOARDS);
}

/**
 * The service starting whatever `current` points at, until it stays up: the launcher's count, then what the supervisor does.
 * Returns the version that runs.
 */
function boot(s: Installed, works: boolean): string {
  for (let starts = 0; starts < 12; starts++) {
    let version = s.current() === nameOf(NEW) ? NEW : OLD;
    if (version === NEW && existsSync(join(s.root, TRIAL_FILE))) {
      if (s.files.starts() >= TRIAL_STARTS) version = OLD;
      else appendFileSync(join(s.root, TRIAL_FILE), `${TRIAL_START}\n`);
    }
    const update = s.as(version);
    const next = update.atStart();
    if (next === "leave") continue;
    if (next === "none") return version;
    // Its migrations have run by the time it can tell.
    s.write("new");
    try {
      update.checkBoards(works ? BOARDS : [BOARDS[0]!, board("two", "Two", "no such column")]);
    } catch (error) {
      update.goBack((error as Error).message);
      continue;
    }
    update.succeeded();
    return version;
  }
  throw new Error("it goes round in circles");
}

describe.skipIf(process.platform === "win32")("an update of Cortex, in its service", () => {
  it("copies the data, starts the new version and keeps the copy and the old release", async () => {
    const s = installed();
    const old = s.as(OLD);
    expect(old.underWay()).toBeNull();
    old.begin(NEW, BOARDS);
    expect(updateLine(s.root)).toBe(`${OLD} → ${NEW}, copying the data`);
    await old.copyAndSwitch(BOARDS);
    expect(old.underWay()).toEqual({ ...s.homes, putsBack: true });
    expect(s.as(NEW).underWay()).toEqual({ ...s.homes, putsBack: false });
    expect(updateLine(s.root)).toContain("starting the new version (0 so far)");
    expect(s.current()).toBe(nameOf(NEW));

    expect(boot(s, true)).toBe(NEW);
    expect(s.data()).toEqual(["new", "new", "new", "new"]);
    expect(s.files.mark()).toBeNull();
    expect(existsSync(join(s.root, TRIAL_FILE))).toBe(false);
    expect(s.as(NEW).outcome()).toMatchObject({ result: "done", from: OLD, to: NEW, told: true, cameBack: false });
    expect(updateLine(s.root)).toContain(`${OLD} → ${NEW} done`);
    expect(existsSync(join(s.homes.cortex, COPY_FOLDER, "data.sqlite"))).toBe(true);
    expect(readdirSync(join(s.root, "releases")).toSorted()).toEqual([nameOf(OLD), nameOf(NEW)].toSorted());
    // The next start is an ordinary one.
    expect(s.as(NEW).atStart()).toBe("none");
  });

  it("brings the old version and the data back when a board doesn't open, and says which", async () => {
    const s = installed();
    await upToRestart(s);
    expect(boot(s, false)).toBe(OLD);
    expect(s.data()).toEqual(["old", "old", "old", "old"]);
    const why = `the board "Two" doesn't open: no such column`;
    expect(s.as(OLD).outcome()).toMatchObject({ result: "failed", why, told: false, cameBack: true });
    expect(s.files.mark()).toBeNull();
    expect(existsSync(join(s.homes.cortex, COPY_FOLDER))).toBe(false);
    // The release that doesn't work isn't kept, so another try downloads it afresh.
    expect(readdirSync(join(s.root, "releases"))).toEqual([nameOf(OLD)]);
  });

  it("brings them back when the new version never gets as far as deciding", async () => {
    const s = installed();
    await upToRestart(s);
    appendFileSync(join(s.root, TRIAL_FILE), `${TRIAL_START}\n`.repeat(TRIAL_STARTS));
    s.write("new");
    expect(boot(s, true)).toBe(OLD);
    expect(s.data()).toEqual(["old", "old", "old", "old"]);
    expect(s.as(OLD).outcome()?.why).toBe(`${NEW} ended 3 times while it was starting`);
  });

  it("knows what went wrong when the new version ends after a try that failed", async () => {
    const s = installed();
    await upToRestart(s);
    s.as(NEW).didntStart("no such column");
    expect(s.as(NEW).atStart()).toBe("try");
    s.install.pointAt(nameOf(OLD));
    expect(boot(s, true)).toBe(OLD);
    expect(s.as(OLD).outcome()?.why).toBe("no such column");
  });

  it("comes back on a full disk, whichever version finds out", async () => {
    for (const told of [true, false]) {
      const s = installed();
      await upToRestart(s);
      s.write("new");
      power.full = true;
      if (told) s.as(NEW).goBack("no such column");
      else appendFileSync(join(s.root, TRIAL_FILE), `${TRIAL_START}\n`.repeat(TRIAL_STARTS));
      expect(boot(s, false)).toBe(OLD);
      expect(s.current()).toBe(nameOf(OLD));
      expect(s.data()).toEqual(["old", "old", "old", "old"]);
      expect(s.files.mark()).toBeNull();
      // It really was full: how it ended couldn't be written down either.
      expect(s.files.outcome()).toBeNull();
      power.full = false;
    }
  });

  it("never tries the new version on data half put back, when the power goes on a full disk", async () => {
    let finished = false;
    for (let left = 1; !finished; left++) {
      const s = installed();
      await upToRestart(s);
      s.write("new");
      // The launcher couldn't count the start, so it ran the old release, and the mark still says that the new one is tried.
      Object.assign(power, { full: true, left, cut: "after" });
      try {
        s.as(OLD).atStart();
        finished = true;
      } catch (error) {
        if (!(error instanceof PowerCut)) throw error;
      }
      Object.assign(power, { full: false, left: Infinity });
      expect(boot(s, false)).toBe(OLD);
      expect(s.data()).toEqual(["old", "old", "old", "old"]);
    }
  });

  it("puts the data back first when the disk is too full to change the release", async () => {
    const s = installed();
    await upToRestart(s);
    s.write("new");
    const pointAt = s.install.pointAt;
    let tries = 0;
    s.install.pointAt = (release) => {
      if (++tries === 1) throw new Error("ENOSPC: no space left on device");
      expect(s.data()).toEqual(["old", "old", "old", "old"]);
      pointAt(release);
    };
    expect(s.as(OLD).atStart()).toBe("none");
    expect(s.current()).toBe(nameOf(OLD));
    expect(s.as(OLD).outcome()).toMatchObject({ cameBack: true });
  });

  it("keeps what is left of the copy when a part of it is gone, and says which", async () => {
    const s = installed();
    await upToRestart(s);
    s.write("new");
    rmSync(join(s.homes.runner, COPY_FOLDER), { recursive: true });
    expect(boot(s, false)).toBe(OLD);
    expect(s.as(OLD).outcome()).toMatchObject({ cameBack: true, dataLeft: true });
    expect(s.as(OLD).outcome()?.why).toContain(`There is no whole copy in ${s.homes.runner}, so the data is as`);
    expect(existsSync(join(s.homes.cortex, COPY_FOLDER, "data.sqlite"))).toBe(true);
  });

  it("puts nothing back when one database is gone from the copy, and keeps the rest of it", async () => {
    const s = installed();
    await upToRestart(s);
    s.write("new");
    rmSync(join(s.homes.cortex, COPY_FOLDER, "boards", "two", "data.sqlite"));
    expect(boot(s, false)).toBe(OLD);
    expect(s.data()).toEqual(["new", "new", "new", "new"]);
    expect(s.as(OLD).outcome()).toMatchObject({ cameBack: true, dataLeft: true });
    expect(existsSync(join(s.homes.runner, COPY_FOLDER, "data.sqlite"))).toBe(true);
  });

  it("isn't done while the way back can't be put out of use, and is once it can", async () => {
    const s = installed();
    await upToRestart(s);
    const update = s.as(NEW);
    expect(update.atStart()).toBe("try");
    power.left = 1;
    power.cut = "before";
    expect(() => update.succeeded()).toThrow(PowerCut);
    expect(s.files.mark()).toMatchObject({ stage: "trying" });
    power.left = Infinity;
    // The launcher's file goes, and the mark's turn fails.
    power.left = 2;
    expect(() => update.succeeded()).toThrow(PowerCut);
    power.left = Infinity;
    update.succeeded();
    expect([s.files.mark(), s.files.onTrial()]).toEqual([null, false]);
    expect(update.outcome()).toMatchObject({ result: "done" });
  });

  it("is done although the older releases can't be removed", async () => {
    const s = installed();
    await upToRestart(s);
    s.install.keepOnly = () => {
      throw new Error("EACCES");
    };
    expect(boot(s, true)).toBe(NEW);
    expect(s.as(NEW).outcome()).toMatchObject({ result: "done" });
  });

  it("doesn't ask of the new version what the old one couldn't do", async () => {
    const s = installed();
    const boards = [BOARDS[0]!, board("two", "Two", "broken")];
    // Not a database at all: it is copied as the file it is.
    writeFileSync(join(s.homes.cortex, "boards", "two", "data.sqlite"), "nonsense");
    const old = s.as(OLD);
    old.begin(NEW, boards);
    await old.copyAndSwitch(boards);
    expect(() => s.as(NEW).checkBoards(boards)).not.toThrow();
    expect(() => s.as(NEW).checkBoards([])).toThrow('the board "One" isn\'t there any more');
  });

  it("goes on with the old version when the copy fails, on data nothing has changed", async () => {
    const s = installed();
    writeFileSync(join(s.homes.cortex, "data.sqlite"), "nonsense");
    const old = s.as(OLD);
    old.begin(NEW, BOARDS);
    await expect(old.copyAndSwitch(BOARDS)).rejects.toThrow("can't be copied");
    old.abandon("no room");
    expect(s.current()).toBe(nameOf(OLD));
    expect(old.outcome()).toMatchObject({ result: "failed", why: "no room", cameBack: false });
    expect(old.atStart()).toBe("none");
  });

  it("leaves a release put in place by hand meanwhile alone, and data another server took up", async () => {
    const byHand = installed();
    await upToRestart(byHand);
    expect(byHand.as("2.0.0").atStart()).toBe("none");
    expect(byHand.files.mark()).toBeNull();
    expect(existsSync(join(byHand.homes.cortex, COPY_FOLDER, "data.sqlite"))).toBe(true);

    const taken = installed();
    await upToRestart(taken);
    taken.write("the app");
    taken.as(NEW).leaveToOther();
    expect(taken.as(NEW).atStart()).toBe("none");
    expect(taken.data()[0]).toBe("the app");
  });

  it("copies nothing while another server has one of the folders", async () => {
    for (const which of ["cortex", "runner"] as const) {
      const s = installed();
      const old = s.as(OLD);
      old.begin(NEW, BOARDS);
      const letGo = takeDataFolder(s.homes[which]);
      await expect(old.copyAndSwitch(BOARDS)).rejects.toThrow(`another server is using ${s.homes[which]}`);
      expect(s.current()).toBe(nameOf(OLD));
      expect(existsSync(join(s.homes.cortex, COPY_FOLDER))).toBe(false);
      letGo();
      // Neither folder is still held by the one that failed.
      await old.copyAndSwitch(BOARDS);
    }
  });

  it("goes back without the runner's folder once another runner had it, and keeps what that wrote and the copy", async () => {
    for (const still of [true, false]) {
      const s = installed();
      await upToRestart(s);
      s.write("new");
      // One that runs now, too busy to answer anything, or one that wrote and has ended.
      const letGo = still ? takeDataFolder(s.homes.runner) : (noteTakenUp(s.homes.runner), () => {});
      expect(boot(s, false)).toBe(OLD);
      expect(s.data()).toEqual(["old", "old", "new", "old"]);
      const outcome = s.as(OLD).outcome();
      expect(outcome).toMatchObject({ result: "failed", cameBack: true });
      expect(outcome?.dataLeft ?? false).toBe(false);
      expect(outcome?.why).toContain(`Another runner has used ${s.homes.runner} since`);
      expect(existsSync(join(s.homes.runner, COPY_FOLDER, "data.sqlite"))).toBe(true);
      expect(existsSync(join(s.homes.cortex, COPY_FOLDER))).toBe(false);
      letGo();
      // The next update copies it afresh, and may put that back.
      s.write("old");
      mkdirSync(join(s.root, "releases", nameOf(NEW), "bin"), { recursive: true });
      writeFileSync(join(s.root, "releases", nameOf(NEW), "bin", SERVER_LAUNCHER_NAME), "#!/bin/sh\n", { mode: 0o755 });
      await upToRestart(s);
      expect(boot(s, false)).toBe(OLD);
      expect(s.data()).toEqual(["old", "old", "old", "old"]);
    }
  });

  it("lets go of Cortex's folder when the runner's can't be had, and puts both back once it can", async () => {
    const s = installed();
    await upToRestart(s);
    s.write("new");
    s.install.pointAt(nameOf(OLD));
    // Not in use: it can't be opened at all, as on a disk that isn't there for a moment.
    const lock = join(s.homes.runner, "in-use.lock");
    rmSync(lock);
    mkdirSync(lock);
    const old = s.as(OLD);
    expect(() => old.atStart()).toThrow("unable to open database file");
    expect(dataFolderInUse(s.homes.cortex)).toBe(false);
    expect(s.files.mark()).toMatchObject({ stage: "trying" });
    rmSync(lock, { recursive: true });
    expect(old.atStart()).toBe("none");
    expect(s.data()).toEqual(["old", "old", "old", "old"]);
    expect(old.outcome()).toMatchObject({ result: "failed", cameBack: true });
  });

  it("puts nothing back once another Cortex had the data, and tries nothing on it", async () => {
    for (const version of [OLD, NEW]) {
      const s = installed();
      await upToRestart(s);
      noteTakenUp(s.homes.cortex);
      s.write("theirs");
      if (version === OLD) s.install.pointAt(nameOf(OLD));
      expect(s.as(version).atStart()).toBe("none");
      expect(s.data()).toEqual(["theirs", "theirs", "theirs", "theirs"]);
      expect(s.files.mark()).toBeNull();
      expect(existsSync(join(s.homes.cortex, COPY_FOLDER, "data.sqlite"))).toBe(true);
    }
  });

  it("asks for the room of the release and the copy, and for less once the release is here", () => {
    const s = installed();
    const update = createServiceUpdate({ install: s.install, homes: () => s.homes, version: OLD, freeAt: () => 1000 });
    const [short] = update.shortOfRoom(nameOf("9.9.9"));
    const [ready] = update.shortOfRoom(nameOf(NEW));
    expect(short!.needed - ready!.needed).toBe(400 * 1024 ** 2);
    expect(ready).toMatchObject({ free: 1000 });
    expect(s.as(OLD).shortOfRoom(null)).toEqual([]);
  });

  // The new version works, or it doesn't; and the power goes at each thing that is written on the way, before or after it.
  // Whatever runs in the end has its own data, all of it, and says how the update ended.
  it.each([
    { works: true, cut: "before" },
    { works: true, cut: "after" },
    { works: false, cut: "before" },
    { works: false, cut: "after" },
  ] as const)("is never a mix after a power cut (new version works: $works, $cut a write)", async ({ works, cut }) => {
    const ends = new Set<string>();
    const bad: unknown[] = [];
    let cuts = 0;
    for (let wasCut = true; wasCut;) {
      const s = installed();
      power.cut = cut;
      power.left = cuts + 1;
      let version: string | null = null;
      try {
        await upToRestart(s);
        version = boot(s, works);
      } catch (error) {
        // `copyAndSwitch` wraps what a copy ran into.
        const cause = (error as Error).cause ?? error;
        if (!(cause instanceof PowerCut)) throw error;
      }
      wasCut = power.left <= 0;
      power.left = Infinity;
      version ??= boot(s, works);
      ends.add(version);
      const outcome = s.files.outcome();
      const say = version === NEW ? "new" : "old";
      const whole = s.data().every((value) => value === say) && s.current() === nameOf(version);
      const over = s.files.mark() === null && !s.files.onTrial();
      // Cut between the end of the trial and saying so, a version that works says nothing; one that failed always does,
      // unless the power went before the update had begun.
      const said = outcome
        ? outcome.result === (version === NEW ? "done" : "failed")
        : version === NEW || (cuts === 0 && cut === "before");
      if (!whole || !over || !said) bad.push({ cuts, version, data: s.data(), current: s.current(), over, outcome });
      if (wasCut) cuts += 1;
    }
    expect(bad).toEqual([]);
    // It was cut everywhere, and not only at the first few.
    expect(cuts).toBeGreaterThan(15);
    expect([...ends].toSorted()).toEqual(works ? [OLD, NEW] : [OLD]);
  });
});
