import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  BACKUPS_PATH,
  BOARDS_PATH,
  BRAND,
  machineNameFrom,
  type BackupHistory,
  type DeployKey,
  type ListedBoard,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addTask,
  backupServer,
  backupsOf,
  contextOf,
  endBackups,
  git,
  pushTo,
  REPO,
  tempDir,
} from "../test/backups.ts";
import { defaultRunGit } from "../integrations/backup/backup.ts";
import { createTestHarness, TEST_SIGN_IN } from "../test/harness.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { UNPUSHED_FOLDER } from "./unpushed.ts";
import { ownFetch } from "../test/ownFetch.ts";

// Every board in one repository, in a folder of its own, in one commit (docs/features/backup.md).

afterEach(endBackups);

const HOUR = 60 * 60_000;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
/** A clock a test moves on. */
function clock() {
  let at = Date.parse("2026-12-01T09:00:00.000Z");
  return { now: () => new Date(at), pass: (ms: number) => (at += ms) };
}

describe("the backup of every board", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("writes them all in one commit, a new board too, each in a folder it keeps", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    const [main] = (await b.s.list()) as [ListedBoard];
    const personal = await b.s.add("Personal");
    addTask(b.s, main, "Ship it");
    addTask(b.s, personal, "Buy milk");
    addTask(b.s, personal, "Buy bread");

    const view = await b.connect();
    expect(view).toMatchObject({
      repository: {
        name: REPO,
        url: `https://github.com/${REPO}`,
        keysUrl: `https://github.com/${REPO}/settings/keys`,
        keyReadable: true,
        public: false,
      },
      status: { running: false, lastError: null, failingSince: null },
      unread: [],
      boards: 2,
    });
    expect(view.status.lastSuccessAt).toBe(view.status.lastRunAt);
    expect(b.folders()).toEqual(["main", "personal"]);
    expect(b.files().filter((file) => !file.includes("/"))).toEqual(["backup.json"]);
    expect(b.log()).toEqual(["Back up: 3 added"]);
    expect(b.read("personal/manifest.json")).toMatchObject({
      instanceId: contextOf(b.s, personal).instanceId,
      machineName: machineNameFrom(hostname()),
      board: { name: "Personal", color: 200, archived: false, tasks: 2 },
    });

    // Nothing changed: nothing to commit, and still a backup that worked.
    expect((await b.run()).status.lastError).toBeNull();
    expect(b.log()).toHaveLength(1);

    // A new board joins by itself, under a free name; a renamed one stays where it is.
    await b.s.json(`${BOARDS_PATH}/${personal.id}`, { method: "PATCH", json: { name: "Home" } });
    await b.s.add("Personal");
    expect(await b.view()).toMatchObject({ boards: 2, waiting: 1 });
    expect(await b.run()).toMatchObject({ boards: 3, waiting: 0 });
    expect(b.folders()).toEqual(["main", "personal", "personal-2"]);
    expect(b.read("personal/manifest.json")).toMatchObject({ board: { name: "Home" } });
    expect(b.read("personal-2/manifest.json")).toMatchObject({ board: { name: "Personal", tasks: 0 } });
  });

  it("goes on with an archived board, and leaves a deleted one's folder", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    const [old, gone] = [await b.s.add("Old work"), await b.s.add("Gone")];
    addTask(b.s, old, "File it");
    addTask(b.s, gone, "Drop it");
    await b.connect();
    for (const { id } of [old, gone]) await b.s.json(`${BOARDS_PATH}/${id}/archive`, { method: "POST" });
    const deleted = await b.s.request(`${BOARDS_PATH}/${gone.id}`, { method: "DELETE", json: { name: "Gone" } });
    expect(deleted.ok).toBe(true);

    expect(await b.run()).toMatchObject({ boards: 2, unread: [], status: { lastError: null } });
    expect(b.read("old-work/manifest.json")).toMatchObject({ board: { archived: true, tasks: 1 } });
    expect(b.folders()).toEqual(["gone", "main", "old-work"]);
    // Another board of that name doesn't take the deleted one's place.
    await b.s.add("Gone");
    await b.run();
    expect(b.folders()).toEqual(["gone", "gone-2", "main", "old-work"]);
  });

  it("goes on by itself after a first backup that failed, and past a lock a stopped git left", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    const hook = join(b.github.folderOf(REPO), "hooks", "pre-receive");
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    // Connected either way: the key is in use, so there is none left to check, and another run is what helps.
    expect(await b.connect()).toMatchObject({ repository: { name: REPO }, status: { lastSuccessAt: null } });
    expect((await b.view()).status.lastError).toContain("push");
    rmSync(hook);
    writeFileSync(join(b.s.config.homeDir, "git-backup", ".git", "index.lock"), "");
    addTask(b.s, (await b.s.list())[0]!, "Ship it");
    expect((await b.run()).status).toMatchObject({ lastError: null, lastSuccessAt: expect.any(String) });
    expect(b.folders()).toEqual(["main"]);
  });

  it("goes on after a first run that had nothing to commit in an empty repository", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    const { backup } = contextOf(b.s, (await b.s.list())[0]!).services;
    const dump = vi.spyOn(backup, "dumpInPieces").mockImplementation(() => {
      throw new Error("database disk image is malformed");
    });
    expect((await b.connect()).status.lastError).toContain("No board can be read");
    expect(git(b.github.folderOf(REPO), "branch", "--all")).toBe("");
    dump.mockRestore();
    expect((await b.run()).status.lastError).toBeNull();
    expect(b.folders()).toEqual(["main"]);
  });

  it("saves what the repository's .gitignore would leave out", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    pushTo(b.github, REPO, (work) => writeFileSync(join(work, ".gitignore"), "build/\n*.png\n"));
    const [main] = (await b.s.list()) as [ListedBoard];
    addTask(b.s, await b.s.add("Build"), "Ship it");
    const { id: taskId } = addTask(b.s, main, "Look");
    const image = { taskId, filename: "shot.png", mime: "image/png", bytes: PNG };
    contextOf(b.s, main).services.attachments.upload(image);
    expect((await b.connect()).status.lastError).toBeNull();
    expect(b.folders()).toEqual(["build", "main"]);
    expect(b.files().filter((file) => file.startsWith("build/tasks/"))).toHaveLength(1);
    expect(b.files().filter((file) => file.endsWith(".png"))).toHaveLength(1);

    // What a killed run left there is cleared, ignored or not.
    writeFileSync(join(b.s.config.homeDir, "git-backup", "build", "half.png"), "");
    await b.run();
    expect(b.files()).not.toContain("build/half.png");
  });

  it("commits nothing of a board that failed halfway, though its folder can't be put back", async () => {
    let stuck = false;
    const b = await backupServer({
      overrides: {
        backupGit: (args, cwd, env) =>
          stuck && args.includes("--") && ["checkout", "clean"].includes(args[0]!)
            ? Promise.resolve({ code: 1, stdout: "", stderr: "Permission denied" })
            : defaultRunGit(args, cwd, env),
      },
    });
    b.github.createRepository(REPO);
    const [main] = (await b.s.list()) as [ListedBoard];
    const broken = await b.s.add("Broken");
    const kept = addTask(b.s, broken, "Kept");
    await b.connect();
    const remote = b.github.folderOf(REPO);
    const before = git(remote, "rev-parse", "main:broken");

    contextOf(b.s, broken).services.tasks.update(kept.id, { title: "Changed" }, "ui");
    const added = await b.s.add("New");
    // The images are what is written last: a folder in place of one fails that.
    const images = [kept, addTask(b.s, added, "New")].map(({ id: taskId }, i) => {
      const board = [broken, added][i]!;
      const image = { taskId, filename: "shot.png", mime: "image/png", bytes: PNG };
      const { id } = contextOf(b.s, board).services.attachments.upload(image);
      return join(b.s.host.moving.attachmentsDirOf(board.id), taskId, `${id}.png`);
    });
    for (const image of images) {
      rmSync(image);
      mkdirSync(image);
    }
    addTask(b.s, main, "Saved");
    stuck = true;
    const view = await b.run();
    expect(view.status.lastError).toBeNull();
    expect(view.unread.map(({ name, saved }) => [name, saved])).toEqual([
      ["Broken", true],
      ["New", false],
    ]);
    // Half of each is there, and none of it was committed.
    expect(git(join(b.s.config.homeDir, "git-backup"), "status", "--porcelain")).toMatch(/broken\/[^]*new\//);
    expect(git(remote, "rev-parse", "main:broken")).toBe(before);
    expect(b.folders()).toEqual(["broken", "main"]);
    expect(b.log()[0]).toBe("Back up: 1 added");

    stuck = false;
    for (const image of images) {
      rmSync(image, { recursive: true });
      writeFileSync(image, PNG);
    }
    expect(await b.run()).toMatchObject({ unread: [], status: { lastError: null } });
    expect(b.folders()).toEqual(["broken", "main", "new"]);
    expect(git(remote, "rev-parse", "main:broken")).not.toBe(before);
  });

  it("keeps the last backup of a board it can't read, says which, and saves the rest", async () => {
    const time = clock();
    const b = await backupServer({ overrides: { now: time.now } });
    b.github.createRepository(REPO);
    const [main] = (await b.s.list()) as [ListedBoard];
    const broken = await b.s.add("Broken");
    addTask(b.s, broken, "Kept");
    await b.connect();
    const before = git(b.github.folderOf(REPO), "rev-parse", "main:broken");

    const { backup } = contextOf(b.s, broken).services;
    const dump = vi.spyOn(backup, "dumpInPieces").mockImplementation(() => {
      throw new Error("database disk image is malformed");
    });
    addTask(b.s, main, "Saved");
    time.pass(HOUR);
    const first = await b.run();
    expect(first.status.lastError).toBeNull();
    const unread = { id: broken.id, name: "Broken", since: time.now().toISOString() };
    expect(first.unread).toEqual([{ ...unread, error: "database disk image is malformed", saved: true }]);
    expect(git(b.github.folderOf(REPO), "rev-parse", "main:broken")).toBe(before);
    expect(b.log()[0]).toBe("Back up: 1 added");

    // Since the first time, not the last.
    time.pass(HOUR);
    expect((await b.run()).unread).toMatchObject([unread]);
    dump.mockRestore();
    expect((await b.run()).unread).toEqual([]);

    // With none to read there is no backup.
    for (const board of [main, broken]) {
      vi.spyOn(contextOf(b.s, board).services.backup, "dumpInPieces").mockImplementation(() => {
        throw new Error("nope");
      });
    }
    expect((await b.run()).status.lastError).toContain("No board can be read");
  });

  it("counts a board as backed up only once GitHub has it", async () => {
    let failing: string | null = null;
    const b = await backupServer({
      overrides: {
        backupGit: (args, cwd, env) =>
          failing && args.includes(failing) && cwd.endsWith("git-backup")
            ? Promise.resolve({ code: 1, stdout: "", stderr: `no ${failing}` })
            : defaultRunGit(args, cwd, env),
      },
    });
    b.github.createRepository(REPO);
    const broken = await b.s.add("Broken");
    addTask(b.s, broken, "Lost");
    failing = "commit";
    expect(await b.connect()).toMatchObject({ boards: 0, waiting: 2, status: { lastError: expect.any(String) } });

    // Nothing of it was committed, so it isn't there though the next backup works.
    const { backup } = contextOf(b.s, broken).services;
    const cannot = () => {
      throw new Error("database disk image is malformed");
    };
    const dump = vi.spyOn(backup, "dumpInPieces").mockImplementation(cannot);
    failing = null;
    const without = await b.run();
    expect(without).toMatchObject({ boards: 1, waiting: 0, status: { lastError: null } });
    expect(without.unread.map(({ name, saved }) => [name, saved])).toEqual([["Broken", false]]);
    expect(b.folders()).toEqual(["main"]);

    // Committed here, it still isn't: only the next push takes it there.
    dump.mockRestore();
    failing = "push";
    expect(await b.run()).toMatchObject({ boards: 1, waiting: 1, unread: [] });
    vi.spyOn(backup, "dumpInPieces").mockImplementation(cannot);
    expect((await b.run()).unread).toMatchObject([{ name: "Broken", saved: false }]);
    failing = null;
    const all = await b.run();
    expect(all).toMatchObject({ boards: 2, unread: [{ name: "Broken", saved: true }], status: { lastError: null } });
    expect(b.folders()).toEqual(["broken", "main"]);

    // Taken off GitHub since, it isn't there any more.
    pushTo(b.github, REPO, (work) => rmSync(join(work, "broken"), { recursive: true }));
    expect(await b.run()).toMatchObject({ boards: 1, unread: [{ name: "Broken", saved: false }] });
  });

  it("backs up what is set in a new Cortex, though it has no tasks and nothing was brought back", async () => {
    const one = await backupServer();
    one.github.createRepository(REPO);
    addTask(one.s, (await one.s.list())[0]!, "First");
    await one.connect();
    const two = await backupServer({ github: one.github });
    expect(await two.connect()).toMatchObject({ boards: 0, waiting: 0, starter: true });
    expect((await two.run()).boards).toBe(0);
    expect(two.folders()).toEqual(["main"]);

    const [main] = (await two.s.list()) as [ListedBoard];
    contextOf(two.s, main).services.settings.update({ trashRetentionDays: 12 });
    expect(await two.view()).toMatchObject({ boards: 0, waiting: 1 });
    // Boards brought back may still take its place.
    expect(await two.run()).toMatchObject({ boards: 1, waiting: 0, starter: true });
    expect(two.folders()).toEqual(["main", "main-2"]);
    const { value_json } = (two.read("main-2/settings.json") as unknown as Array<Record<string, unknown>>).find(
      ({ key }) => key === "trashRetentionDays",
    )!;
    expect(value_json).toBe("12");
  });

  it("shares a repository with another Cortex, each with folders of its own", async () => {
    const one = await backupServer();
    one.github.createRepository(REPO);
    addTask(one.s, (await one.s.list())[0]!, "First");
    await one.connect();
    const two = await backupServer({ github: one.github });
    addTask(two.s, (await two.s.list())[0]!, "Second");
    expect((await two.connect()).status.lastError).toBeNull();
    expect((await one.run()).status.lastError).toBeNull();
    expect((await two.run()).status.lastError).toBeNull();
    expect(one.folders()).toEqual(["main", "main-2"]);
    const [first, second] = [one.read("main/manifest.json"), one.read("main-2/manifest.json")];
    expect(first.instanceId).not.toBe(second.instanceId);

    // Both made a board of one name, one after the other.
    await one.s.add("Trips");
    await two.s.add("Trips");
    await one.run();
    expect((await two.run()).status.lastError).toBeNull();
    expect(one.folders()).toEqual(["main", "main-2", "trips", "trips-2"]);
  });

  it("sets aside commits it couldn't push when another took their folder first", async () => {
    const one = await backupServer();
    one.github.createRepository(REPO);
    await one.connect();
    const two = await backupServer({ github: one.github });
    const key = await two.post<DeployKey>("key", { repository: REPO });
    one.github.addKey(REPO, key.publicKey);
    await two.post("connect", { publicKey: key.publicKey });
    await two.s.add("Trips");
    await one.s.add("Trips");
    // It can still fetch, so its commit stays behind while the other's goes ahead.
    one.github.addKey(REPO, key.publicKey, { readOnly: true });
    expect((await two.run()).status.lastError).toContain("read only");
    await one.run();
    one.github.addKey(REPO, key.publicKey);
    expect((await two.run()).status.lastError).toBeNull();
    expect(two.folders()).toEqual(["main", "main-2", "trips", "trips-2"]);
    expect(two.warnings.join("\n")).toContain("unpushed-backups-");
  });

  it("doesn't take another server's folder for the last backup of a board of that name", async () => {
    const one = await backupServer();
    one.github.createRepository(REPO);
    await one.connect();
    const two = await backupServer({ github: one.github });
    const key = await two.post<DeployKey>("key", { repository: REPO });
    one.github.addKey(REPO, key.publicKey);
    await two.post("connect", { publicKey: key.publicKey });
    const trips = await two.s.add("Trips");
    await one.s.add("Trips");
    one.github.addKey(REPO, key.publicKey, { readOnly: true });
    expect((await two.run()).status.lastError).toContain("read only");
    await one.run();
    one.github.addKey(REPO, key.publicKey);

    // Its own folder never got there, and it can't be written again: the one on GitHub is the other's.
    const { backup } = contextOf(two.s, trips).services;
    const dump = vi.spyOn(backup, "dumpInPieces").mockImplementation(() => {
      throw new Error("database disk image is malformed");
    });
    const view = await two.run();
    expect(two.folders()).toContain("trips");
    expect(view).toMatchObject({ status: { lastError: null }, unread: [{ name: "Trips", saved: false }] });
    dump.mockRestore();
    await two.run();
    // Nor does it need the board to say which is its own.
    const open = two.s.host.moving.contextOf.bind(two.s.host.moving);
    vi.spyOn(two.s.host.moving, "contextOf").mockImplementation((id) => (id === trips.id ? null : open(id)));
    expect((await two.run()).unread).toMatchObject([{ name: "Trips", saved: true }]);
  });

  it("saves a project once that moves between two boards while they are written", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    const [main] = (await b.s.list()) as [ListedBoard];
    const personal = await b.s.add("Personal");
    const task = addTask(b.s, personal, "Travels");
    await b.connect();

    const taskFiles = () => b.files().filter((file) => file.includes("/tasks/"));
    expect(taskFiles()).toHaveLength(1);
    // Right after the first board was read, which is before the second: once each way.
    for (const [from, to] of [
      [personal, main],
      [main, personal],
    ] as const) {
      const { backup } = contextOf(b.s, main).services;
      const read = backup.dumpInPieces.bind(backup);
      const moving: Array<Promise<unknown>> = [];
      const dump = vi.spyOn(backup, "dumpInPieces").mockImplementation(() => {
        const dumped = read();
        if (moving.length === 0) {
          const input = { projectId: task.projectId, into: null, to: { board: to.id } };
          moving.push(b.s.host.projectMoves.move(from.id, input));
        }
        return dumped;
      });
      expect((await b.run()).status.lastError).toBeNull();
      await Promise.all(moving);
      dump.mockRestore();
      expect(contextOf(b.s, to).services.tasks.summaries({})).toHaveLength(1);
      expect(taskFiles().map((file) => file.split("/")[0])).toEqual([to.name.toLowerCase()]);
    }
  });

  it("writes only boards that changed since their last backup, or whose folder did", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    const [main] = (await b.s.list()) as [ListedBoard];
    const personal = await b.s.add("Personal");
    const task = addTask(b.s, personal, "Buy milk");
    addTask(b.s, main, "Plan it");
    await b.connect();
    const folder = (name: string) => join(b.s.config.homeDir, "git-backup", name);
    /** Which boards a run looks into the files of: it takes away what an old version left there. */
    const written = async () => {
      const left = ["main", "personal"].map((name) => join(folder(name), "tasks", ".git", "x.json.tmp"));
      for (const file of left) {
        // In a folder git neither tracks nor clears.
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, "");
      }
      expect((await b.run()).status.lastError).toBeNull();
      return ["main", "personal"].filter((_, i) => !existsSync(left[i]!));
    };
    expect(await written()).toEqual([]);

    addTask(b.s, main, "Ship it");
    expect(await written()).toEqual(["main"]);
    expect(await written()).toEqual([]);

    // A new name or colour is in the manifest, and isn't in the board's own database.
    await b.s.json(`${BOARDS_PATH}/${personal.id}`, { method: "PATCH", json: { color: 10 } });
    expect(await written()).toEqual(["personal"]);
    expect(b.read("personal/manifest.json")).toMatchObject({ board: { color: 10 } });

    // What every board shares is in each one's backup.
    contextOf(b.s, main).services.skills.add({ body: "---\nname: triage\ndescription: Triage\n---\nLook." });
    expect(await written()).toEqual(["main", "personal"]);

    // Somebody changed the backup on GitHub: it is put right, though the board is as it was.
    const file = b.files().find((path) => path.startsWith("personal/tasks/"))!;
    pushTo(b.github, REPO, (work) => writeFileSync(join(work, file), "{}\n"));
    expect(await written()).toEqual(["personal"]);
    expect(b.read(file)).toMatchObject({ task: { id: task.id } });

    // An image whose file isn't there yet comes with a later backup, though the board doesn't change again.
    const image = { taskId: task.id, filename: "shot.png", mime: "image/png", bytes: PNG };
    const { id } = contextOf(b.s, personal).services.attachments.upload(image);
    const path = join(b.s.host.moving.attachmentsDirOf(personal.id), task.id, `${id}.png`);
    rmSync(path);
    expect(await written()).toEqual(["personal"]);
    writeFileSync(path, PNG);
    expect(await written()).toEqual(["personal"]);
    expect(b.files()).toContain(`personal/attachments/${task.id}/${id}.png`);
    expect(await written()).toEqual([]);
  });

  it("goes on after a run that was killed amid a rebase, with folders half written", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    await b.connect();
    const clone = join(b.s.config.homeDir, "git-backup");
    const as = ["-c", "user.name=Kay", "-c", "user.email=kay@localhost"];
    const commit = (text: string) => {
      writeFileSync(join(clone, "README.md"), text);
      git(clone, "add", "README.md");
      git(clone, ...as, "commit", "--quiet", "-m", text);
    };
    // Two commits that can't go on top of each other: git stops halfway, on no branch.
    commit("One");
    git(clone, "branch", "other", "HEAD~1");
    git(clone, "checkout", "--quiet", "other");
    commit("Two");
    git(clone, "checkout", "--quiet", "main");
    expect(() => git(clone, ...as, "rebase", "--quiet", "other")).toThrow("rebase");
    expect(existsSync(join(clone, ".git", "rebase-merge"))).toBe(true);
    mkdirSync(join(clone, "trips"));
    writeFileSync(join(clone, "trips", "half.json"), "{");

    await b.s.add("Trips");
    expect((await b.run()).status.lastError).toBeNull();
    expect(b.folders()).toEqual(["main", "trips"]);
    expect(b.files()).not.toContain("trips/half.json");
    expect(b.warnings.join("\n")).not.toContain("unpushed-backups-");
  });

  it("doesn't put back a backup that was taken off GitHub", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    const [main] = (await b.s.list()) as [ListedBoard];
    addTask(b.s, main, "Stays");
    await b.connect();
    addTask(b.s, main, "Hides a password");
    await b.run();
    const secret = git(b.github.folderOf(REPO), "rev-parse", "main").trim();
    git(b.github.folderOf(REPO), "update-ref", "refs/heads/main", "main~1");
    addTask(b.s, main, "Later");
    expect((await b.run()).status.lastError).toBeNull();
    expect(b.log()).toHaveLength(2);
    expect(git(b.github.folderOf(REPO), "rev-list", "main")).not.toContain(secret);
  });

  it("backs up by itself soon after the start and then every hour", async () => {
    const time = clock();
    const b = await backupServer({ overrides: { now: time.now } });
    b.github.createRepository(REPO);
    await b.connect();
    const s = await b.s.restart();
    const backup = s.host.backup!;
    const [main] = (await s.list()) as [ListedBoard];
    const commits = () => b.log().length;
    /** Lets the scheduler's own time pass, and what it started end. */
    const wait = async (seconds: number) => {
      vi.advanceTimersByTime(seconds * 1000);
      const { running } = backup.view().status;
      if (running) await backup.run();
      return running;
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      backup.start();
      expect(await wait(10)).toBe(false);
      addTask(s, main, "One");
      expect(await wait(10)).toBe(true);
      expect(commits()).toBe(2);
      time.pass(HOUR - 60_000);
      addTask(s, main, "Two");
      expect(await wait(60)).toBe(false);
      time.pass(60_000);
      expect(await wait(60)).toBe(true);
      expect(commits()).toBe(3);
      backup.stop();
      time.pass(HOUR);
      expect(await wait(120)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("catches up after GitHub couldn't be reached", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    const [main] = (await b.s.list()) as [ListedBoard];
    const { status } = await b.connect();
    b.github.removeKeys();
    addTask(b.s, main, "Offline");
    const failed = await b.run();
    expect(failed.status.lastError).toContain("Permission denied (publickey)");
    expect(failed.status.lastSuccessAt).toBe(status.lastSuccessAt);
    expect(b.log()).toHaveLength(1);

    await b.connect();
    expect(b.log()).toEqual(["Back up: 1 added", "Back up: settings and history"]);
  });
});

describe("a backup that keeps failing", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("tells every board once it failed for a day, over a restart, and takes it back when it works", async () => {
    const time = clock();
    const b = await backupServer({ overrides: { now: time.now } });
    b.github.createRepository(REPO);
    const personal = await b.s.add("Personal");
    await b.connect();
    b.github.removeKeys();
    const notices = (s = b.s) =>
      s.host
        .readable()
        .flatMap(({ ctx }) => ctx.services.notifications.list({ kind: "backup_notice" }).items)
        .filter((n) => n.readAt === null);

    time.pass(HOUR);
    const { failingSince } = (await b.run()).status;
    expect(failingSince).toBe(time.now().toISOString());
    time.pass(23 * HOUR);
    await b.run();
    expect(notices()).toEqual([]);

    const s = await b.s.restart();
    const again = backupsOf(s, b.github);
    time.pass(HOUR);
    expect((await again.run()).status.failingSince).toBe(failingSince);
    expect(notices(s).map((n) => n.title)).toEqual([
      "Your boards aren't being backed up",
      "Your boards aren't being backed up",
    ]);
    expect(notices(s)[0]!.body).toContain("since 1 December");
    // Read, it doesn't come again.
    contextOf(s, personal).services.notifications.markAllRead();
    time.pass(HOUR);
    await again.run();
    expect(notices(s)).toHaveLength(1);

    await again.connect();
    expect((await again.view()).status).toMatchObject({ lastError: null, failingSince: null });
    expect(notices(s)).toEqual([]);
  });
});

describe("a board that was archived while the backup failed", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  const failed = async () => {
    const time = clock();
    const b = await backupServer({ overrides: { now: time.now } });
    b.github.createRepository(REPO);
    const personal = await b.s.add("Personal");
    await b.connect();
    b.github.removeKeys();
    await b.run();
    time.pass(25 * HOUR);
    await b.run();
    const turn = (what: "archive" | "restore") => b.s.json(`${BOARDS_PATH}/${personal.id}/${what}`, { method: "POST" });
    const unread = () =>
      contextOf(b.s, personal)
        .services.notifications.list({ kind: "backup_notice" })
        .items.filter((n) => n.readAt === null);
    expect(unread()).toHaveLength(1);
    await turn("archive");
    return { b, time, turn, unread };
  };

  it("has no notice left once it is back, when the backup works again or is disconnected", async () => {
    const works = await failed();
    expect((await works.b.connect()).status.lastError).toBeNull();
    await works.turn("restore");
    expect(works.unread()).toEqual([]);

    const off = await failed();
    await off.b.s.request(`${BACKUPS_PATH}/repository`, { method: "DELETE" });
    await off.turn("restore");
    expect(off.unread()).toEqual([]);
  });

  it("is told of the failure there is now, not the one that is over", async () => {
    const { b, time, turn, unread } = await failed();
    const [before] = unread();
    await b.connect();
    b.github.removeKeys();
    time.pass(48 * HOUR);
    await b.run();
    await turn("restore");
    expect(unread()).toEqual([]);
    time.pass(25 * HOUR);
    await b.run();
    expect(unread()).toHaveLength(1);
    expect(unread()[0]!.id).not.toBe(before!.id);
  });
});

/** Connects another repository. */
async function goElsewhere(b: Awaited<ReturnType<typeof backupServer>>): Promise<void> {
  b.github.createRepository("kay/new");
  expect((await b.connect("kay/new")).status.lastError).toBeNull();
}

describe("the storage bucket's copies", () => {
  it("are of every board only once each has one that is known of", async () => {
    const b = await backupServer();
    const [main] = (await b.s.list()) as [ListedBoard];
    const work = await b.s.add("Work");
    const images = { copied: 1, waiting: 0, missing: 0, lastCopiedAt: null, error: null };
    const copied = (board: ListedBoard, lastCopiedAt: string | null) =>
      vi.spyOn(contextOf(b.s, board).integrations, "bucketStatus").mockReturnValue({
        name: "boards",
        database: { lastCopiedAt, error: null, waiting: lastCopiedAt ? 0 : 1 },
        images,
      });
    const at = "2026-12-14T10:00:00.000Z";
    copied(main, at);
    copied(work, null);
    expect((await b.view()).bucket).toMatchObject({
      database: { lastCopiedAt: at, waiting: 1 },
      images: { copied: 2 },
    });
    copied(work, at);
    expect((await b.view()).bucket).toMatchObject({ database: { lastCopiedAt: at, waiting: 0 } });
    // One that can't be opened has nobody to say.
    const readable = b.s.host.readable();
    vi.spyOn(b.s.host, "readable").mockReturnValue(readable.filter(({ id }) => id !== work.id));
    expect((await b.view()).bucket).toMatchObject({ database: { waiting: 1 } });
  });
});

describe("connecting a repository", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("tells a missing key, one without write access and a wrong repository apart", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO, { public: true });
    expect((await b.s.request(`${BACKUPS_PATH}/check`, { method: "POST", json: {} })).status).toBe(409);
    const elsewhere = { method: "POST", json: { repository: "https://gitlab.com/kay/board" } };
    expect((await b.s.request(`${BACKUPS_PATH}/key`, elsewhere)).status).toBe(400);
    const { publicKey, keysUrl } = await b.post<DeployKey>("key", { repository: `https://github.com/${REPO}` });
    expect(publicKey).toMatch(/^ssh-ed25519 \S+ \S+$/);
    expect(keysUrl).toBe(`https://github.com/${REPO}/settings/keys`);
    // Opening the dialog again doesn't make the pasted key worthless.
    expect((await b.post<DeployKey>("key", { repository: REPO })).publicKey).toBe(publicKey);
    expect(await b.post("check")).toMatchObject({ status: "key_missing", public: true });
    await expect(b.post("connect", { publicKey })).rejects.toThrow("Permission denied");

    b.github.addKey(REPO, publicKey, { readOnly: true });
    expect(await b.post("check")).toMatchObject({ status: "read_only", content: null });
    b.github.addKey("kay/other", publicKey);
    expect(await b.post("check")).toMatchObject({ status: "not_found" });
    b.github.addKey(REPO, publicKey);
    expect(await b.post("check")).toEqual({ status: "ready", message: null, content: "empty", public: true });
    // Checking pushes nothing.
    expect(git(b.github.folderOf(REPO), "branch", "--all")).toBe("");
  });

  it("sends nothing to a repository that isn't private until its owner agreed to that", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    b.github.createRepository("kay/other");
    const sent = () => git(b.github.folderOf(REPO), "branch", "--all");
    const { publicKey } = await b.post<DeployKey>("key", { repository: REPO });
    b.github.addKey(REPO, publicKey);

    // GitHub doesn't say: held until its owner goes on without knowing.
    b.github.keepSilent(true);
    expect(await b.post("check")).toMatchObject({ status: "ready", public: null });
    await expect(b.post("connect", { publicKey })).rejects.toThrow("didn't say whether");
    // It turns out to be public, which is more than they agreed to.
    b.github.keepSilent(false);
    b.github.makePublic(REPO);
    await expect(b.post("connect", { publicKey, evenIf: "unknown" })).rejects.toThrow("is public");
    // Nor does a yes count for a key they weren't shown.
    await expect(b.post("connect", { publicKey: "ssh-ed25519 other", evenIf: "public" })).rejects.toThrow(
      "Another repository",
    );
    expect(sent()).toBe("");
    expect((await b.view()).repository).toBeNull();

    expect(await b.post("connect", { publicKey, evenIf: "public" })).toMatchObject({
      repository: { name: REPO, public: true },
      status: { lastError: null },
    });
    expect(sent()).not.toBe("");
    b.github.keepSilent(true);
    expect((await b.connect("kay/other", "unknown")).repository).toMatchObject({ name: "kay/other", public: null });
  });

  it("takes a repository with a README, and refuses one with something else in it", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    pushTo(b.github, REPO, (work) => writeFileSync(join(work, "README.md"), "Backups\n"), "Initial commit");
    expect((await b.connect()).status.lastError).toBeNull();
    expect(b.log()).toEqual(["Back up: settings and history", "Initial commit"]);
    // Edited on GitHub since: the next push isn't rejected.
    pushTo(b.github, REPO, (work) => writeFileSync(join(work, "README.md"), "Edited\n"), "Edit README");
    addTask(b.s, (await b.s.list())[0]!, "After");
    expect((await b.run()).status.lastError).toBeNull();
    expect(b.log().slice(0, 2)).toEqual(["Back up: 1 added", "Edit README"]);

    b.github.createRepository("kay/app");
    pushTo(b.github, "kay/app", (work) => writeFileSync(join(work, "app.js"), ""));
    await expect(b.connect("kay/app")).rejects.toThrow("holds something else");
    expect((await b.view()).repository?.name).toBe(REPO);
  });

  it("keeps the key in use until the next one works", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    await b.connect();
    const { publicKey } = await b.post<DeployKey>("key", { repository: REPO });
    await expect(b.post("connect", { publicKey })).rejects.toThrow("Permission denied");
    expect((await b.run()).status.lastError).toBeNull();
  });

  it("moves to another repository, and disconnects", async () => {
    const b = await backupServer();
    const clone = join(b.s.config.homeDir, "git-backup");
    b.github.createRepository(REPO);
    b.github.createRepository("kay/new");
    await b.connect();
    expect((await b.connect("kay/new")).status.lastError).toBeNull();
    expect(b.files("kay/new")).toContain("main/manifest.json");
    expect(git(clone, "remote", "get-url", "origin")).toBe("git@github.com:kay/new.git");

    expect((await b.s.request(`${BACKUPS_PATH}/repository`, { method: "DELETE" })).status).toBe(204);
    expect(await b.view()).toMatchObject({
      repository: null,
      status: { lastRunAt: null, lastSuccessAt: null, lastError: null },
    });
    expect(existsSync(clone)).toBe(false);
    expect((await b.s.request(`${BACKUPS_PATH}/run`, { method: "POST", json: {} })).status).toBe(409);
    expect(b.files("kay/new")).toContain("main/manifest.json");
    // Connected again, its folders are still its own, and there is nothing to push.
    const before = b.log("kay/new");
    expect((await b.connect("kay/new")).status.lastError).toBeNull();
    expect(b.log("kay/new")).toEqual(before);
  });

  it("fills a repository that was deleted and made again under the same name", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    await b.connect();
    rmSync(b.github.folderOf(REPO), { recursive: true, force: true });
    b.github.createRepository(REPO);
    expect((await b.connect()).status.lastError).toBeNull();
    expect(b.files()).toContain("main/manifest.json");
  });

  it("keeps backups only the clone has, and says where, when it stops or goes somewhere else", async () => {
    const kept = async (leave: (b: Awaited<ReturnType<typeof backupServer>>) => Promise<unknown>) => {
      const b = await backupServer();
      b.github.createRepository(REPO);
      const [main] = (await b.s.list()) as [ListedBoard];
      addTask(b.s, main, "Offline");
      await b.connect();
      await leave(b);
      const home = join(b.s.config.homeDir, UNPUSHED_FOLDER);
      const folders = existsSync(home) ? readdirSync(home).map((name) => join(home, name)) : [];
      const notices = contextOf(b.s, main).services.notifications.list({ kind: "backup_notice" }).items;
      return { b, main, folders, notices };
    };
    const offline = async (b: Awaited<ReturnType<typeof backupServer>>) => {
      b.github.removeKeys();
      addTask(b.s, (await b.s.list())[0]!, "Never pushed");
      expect((await b.run()).status.lastError).not.toBeNull();
    };
    const disconnect = (b: Awaited<ReturnType<typeof backupServer>>) =>
      b.s.request(`${BACKUPS_PATH}/repository`, { method: "DELETE" });

    // All of it is on GitHub: there is nothing to keep.
    expect(await kept(disconnect)).toMatchObject({ folders: [], notices: [] });

    for (const next of [disconnect, goElsewhere]) {
      const { b, folders, notices } = await kept(async (server) => {
        await offline(server);
        await next(server);
      });
      expect(folders).toHaveLength(1);
      expect(git(folders[0]!, "log", "--format=%s").split("\n")).toHaveLength(2);
      expect(notices).toMatchObject([{ title: "Some backups aren't on GitHub", readAt: null }]);
      expect(notices[0]!.body).toContain(folders[0]);
      expect(b.warnings.join("\n")).toContain(folders[0]);
      expect(existsSync(join(b.s.config.homeDir, "git-backup"))).toBe(next === goElsewhere);
    }

    // Deleted there and made again: what was pushed is nowhere but here.
    const again = await kept(async (b) => {
      rmSync(b.github.folderOf(REPO), { recursive: true, force: true });
      b.github.createRepository(REPO);
      expect((await b.connect()).status.lastError).toBeNull();
    });
    expect(again.folders).toHaveLength(1);
    expect(again.notices).toHaveLength(1);
  });

  it("says when the cookie secret changed, and goes on with a new key", async () => {
    const signIn = { ...TEST_SIGN_IN, provider: { kind: "local" as const } };
    const b = await backupServer({ config: { signIn: { ...signIn, cookieSecret: "a".repeat(40) } } });
    b.github.createRepository(REPO);
    const good = await b.connect();
    await b.s.stop();
    const next = await backupServer({
      github: b.github,
      config: { ...b.s.config, signIn: { ...signIn, cookieSecret: "b".repeat(40) } },
    });
    expect((await next.view()).repository).toMatchObject({ name: REPO, keyReadable: false });
    const { status } = await next.run();
    expect(status.lastError).toContain("cookie secret changed");
    expect(status.lastSuccessAt).toBe(good.status.lastSuccessAt);
    expect(await next.connect()).toMatchObject({ repository: { keyReadable: true }, status: { lastError: null } });
  });

  it("never gives the private key away", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    // A temp folder of this test's own: the system's is shared with every other test run on the machine, whose keys
    // come and go in it while this one looks.
    const temp = tempDir();
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, temp);
    try {
      await b.connect();
    } finally {
      vi.unstubAllEnvs();
    }
    const { store } = b.s.host;
    const { sealed } = store.db.prepare("SELECT sealed FROM secrets WHERE name = 'backup-key'").get() as {
      sealed: string;
    };
    const answers = await Promise.all(
      [BACKUPS_PATH, "/api/settings", "/api/board"].map(async (path) => (await b.s.request(path)).text()),
    );
    const dump = b.s.host.readable()[0]!.ctx.services.backup.dump();
    const seen = [...answers, ...b.warnings, JSON.stringify(dump)].join("\n");
    for (const secret of ["PRIVATE KEY", sealed]) expect(seen).not.toContain(secret);
    expect(sealed).not.toContain("PRIVATE KEY");
    // Nor left on disk: in the temp folder, or the clone's git config.
    expect(readdirSync(temp).filter((name) => name.startsWith(`${BRAND.id}-key-`))).toEqual([]);
    expect(git(join(b.s.config.homeDir, "git-backup"), "config", "--list", "--local")).not.toContain("ssh");
  });

  it("is the owner's at a browser alone, and not on a machine's runner", async () => {
    const { s } = await backupServer();
    // As an agent on this computer calls it: no page of the server sent it.
    const status = async (path: string, method = "GET") =>
      (await ownFetch(`${s.server.url}${BACKUPS_PATH}${path}`, { method })).status;
    for (const path of ["", "/boards", "/history?folder=main"]) expect(await status(path)).toBe(403);
    for (const path of ["/run", "/key", "/restore-tasks", "/bring-back"]) expect(await status(path, "POST")).toBe(403);
    const runner = createTestHarness({ role: "runner" });
    expect((await runner.request(BACKUPS_PATH)).status).toBe(404);
  });
});

describe("the server on another computer", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("goes on with the same folders after its database came back without its clone", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    const personal = await b.s.add("Personal");
    addTask(b.s, personal, "Buy milk");
    await b.connect();
    await b.s.stop();
    // What the bucket or a move brings: the databases, not the files beside them.
    renameSync(join(b.s.config.homeDir, "git-backup"), join(tempDir(), "gone"));
    const next = await backupServer({ github: b.github, config: b.s.config });
    // Before its first backup there, too, it can say what there is.
    expect(await next.s.json<BackupHistory>(`${BACKUPS_PATH}/history?folder=personal`)).toMatchObject({
      commits: { length: 1 },
      more: false,
    });
    expect((await next.run()).status.lastError).toBeNull();
    expect(b.folders()).toEqual(["main", "personal"]);
    expect(b.log()).toHaveLength(1);
  });

  it("starts from GitHub's again when the clone it finds is one it left behind, and keeps what only that has", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    const [main] = (await b.s.list()) as [ListedBoard];
    addTask(b.s, main, "Since taken off GitHub");
    await b.connect();
    b.github.removeKeys();
    addTask(b.s, main, "Made offline");
    await b.run();
    await b.s.stop();
    const clone = join(b.s.config.homeDir, "git-backup");
    const left = join(tempDir(), "left");
    const before = git(clone, "rev-list", "HEAD").split("\n");
    expect(before).toHaveLength(2);

    // It moves away, where the repository is deleted and made again under the same name, and then back.
    renameSync(clone, left);
    rmSync(b.github.folderOf(REPO), { recursive: true });
    b.github.createRepository(REPO);
    const away = await backupServer({ github: b.github, config: b.s.config });
    expect((await away.connect()).status.lastError).toBeNull();
    await away.s.stop();
    rmSync(clone, { recursive: true });
    renameSync(left, clone);

    const back = await backupServer({ github: b.github, config: b.s.config });
    addTask(back.s, main, "Back again");
    expect((await back.run()).status.lastError).toBeNull();
    const pushed = git(b.github.folderOf(REPO), "rev-list", "main").split("\n");
    expect(pushed.filter((commit) => before.includes(commit))).toEqual([]);
    expect(back.log()).toEqual(["Back up: 1 added", "Back up: 2 added"]);
    const [kept] = readdirSync(join(b.s.config.homeDir, UNPUSHED_FOLDER));
    expect(git(join(b.s.config.homeDir, UNPUSHED_FOLDER, kept!), "rev-parse", "HEAD")).toBe(before[0]);
    // From then on that clone is its own.
    const next = backupsOf(await back.s.restart(), b.github);
    await next.run();
    expect(readdirSync(join(b.s.config.homeDir, UNPUSHED_FOLDER))).toHaveLength(1);
  });
});
