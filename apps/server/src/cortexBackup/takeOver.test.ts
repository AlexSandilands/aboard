import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKUPS_PATH, type BackupHistory, type Backups, type ListedBoard } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardConfig } from "../boards/folders.ts";
import { openDatabase, transaction, type Db } from "../db/database.ts";
import { createRepos } from "../db/repos/index.ts";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import { createKeyPair } from "../integrations/backup/deployKey.ts";
import { BOARD_SECRETS_SALT, createSealedStore } from "../services/access/secrets.ts";
import { writeDumpDir } from "../services/backup/files.ts";
import { writeRepoIndex } from "../services/backup/repo.ts";
import { addTask, backupServer, backupsOf, contextOf, endBackups, git, pushTo, REPO } from "../test/backups.ts";
import type { BoardsServer } from "../test/boards.ts";
import type { createGithubSsh } from "../test/fakeGithubSsh.ts";
import { LOCAL_SIGN_IN } from "../test/serverConfig.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { UNPUSHED_FOLDER } from "./unpushed.ts";

// The first start after each board had a backup of its own (docs/features/backup.md#from-a-backup-of-each-board).

afterEach(endBackups);

type Github = ReturnType<typeof createGithubSsh>;
interface Own {
  board: ListedBoard;
  repository: string;
  folder: string;
  /** Its first push failed: what it saved is in its clone alone. */
  neverPushed?: boolean;
}

const configOf = (s: BoardsServer, { id }: ListedBoard) => {
  const { first } = s.host.store.boards.get(id)!;
  return boardConfig(s.config, { id, first });
};

const secretsIn = (db: Db, cookieSecret = LOCAL_SIGN_IN.cookieSecret) =>
  createSealedStore(
    { repo: createRepos(db).secrets, write: (fn) => transaction(db, fn), now: () => new Date() },
    cookieSecret,
    BOARD_SECRETS_SALT,
  );

/** Backs a board up as it did by itself: its folder in the repository, a clone of its own, its settings and its key. */
function ownBackup(s: BoardsServer, github: Github, own: Own, cookieSecret?: string): void {
  const { board, repository, folder, neverPushed } = own;
  const ctx = contextOf(s, board);
  const { dbPath, homeDir } = configOf(s, board);
  const dump = ctx.services.backup.dump();
  dump.manifest = { ...dump.manifest, instanceId: ctx.instanceId, machineName: folder };
  const fill = (work: string) => {
    mkdirSync(join(work, folder));
    writeDumpDir(join(work, folder), dump);
    writeRepoIndex(work);
  };
  const clone = join(homeDir, "backup");
  if (!neverPushed) pushTo(github, repository, fill, "Back up board: 1 added");
  git(homeDir, "clone", "--quiet", github.folderOf(repository), clone);
  git(clone, "remote", "set-url", "origin", `git@github.com:${repository}.git`);
  if (neverPushed) {
    fill(clone);
    git(clone, "add", "-A");
    git(clone, "-c", "user.name=Kay", "-c", "user.email=kay@localhost", "commit", "--quiet", "-m", "Back up board");
  }
  const key = createKeyPair("backup");
  github.addKey(repository, key.publicKey);
  const db = openDatabase(dbPath);
  try {
    const { settings } = createRepos(db);
    settings.set("backupEnabled", true);
    settings.set("backupRemote", `git@github.com:${repository}.git`);
    settings.set("backupIntervalMinutes", 360);
    settings.set("machineName", folder);
    secretsIn(db, cookieSecret).set("backup-key", JSON.stringify({ repository, ...key }));
    secretsIn(db, cookieSecret).set("backup-key-next", JSON.stringify({ repository, ...key }));
  } finally {
    db.close();
  }
}

/** What is left of a board's own backup. */
function leftOf(s: BoardsServer, board: ListedBoard) {
  const { dbPath, homeDir } = configOf(s, board);
  const db = openDatabase(dbPath);
  try {
    const { settings, secrets } = createRepos(db);
    return {
      settings: [...settings.all().keys()].filter((key) => key.startsWith("backup")),
      secrets: secrets.names(),
      clone: existsSync(join(homeDir, "backup")),
    };
  } finally {
    db.close();
  }
}
const NOTHING = { settings: [], secrets: [], clone: false };

/** A server as the version before left it, stopped. `backups` says which board backed up where. */
async function before(backups: (boards: ListedBoard[]) => Own[], cookieSecret?: string) {
  const b = await backupServer();
  const [main] = (await b.s.list()) as [ListedBoard];
  const personal = await b.s.add("Personal");
  addTask(b.s, main, "Ship it");
  addTask(b.s, personal, "Buy milk");
  const own = backups([main, personal]);
  for (const { repository } of own) {
    if (!existsSync(b.github.folderOf(repository))) b.github.createRepository(repository);
  }
  for (const each of own) ownBackup(b.s, b.github, each, cookieSecret);
  b.s.host.store.write(() => b.s.host.store.settings.delete("boardBackupsTaken"));
  const { dbPath } = configOf(b.s, personal);
  await b.s.stop();
  return {
    ...b,
    main,
    personal,
    /** Personal's database. */
    dbPath,
    start: (overrides?: IntegrationOverrides) =>
      backupServer({ github: b.github, config: b.s.config, ...(overrides ? { overrides } : {}) }),
  };
}

describe("the first start after boards had backups of their own", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("goes on with the one there is, in the same folder, and takes the other boards in", async () => {
    const old = await before(([main]) => [{ board: main!, repository: REPO, folder: "cortex" }]);
    const b = await old.start();
    expect(await b.view()).toMatchObject({ repository: { name: REPO, keyReadable: true }, boards: 1, waiting: 1 });
    expect(leftOf(b.s, old.main)).toEqual(NOTHING);
    // The clone goes on as the server's.
    expect(existsSync(join(b.s.config.homeDir, "git-backup", ".git"))).toBe(true);

    expect(await b.run()).toMatchObject({ status: { lastError: null }, unread: [] });
    expect(b.folders()).toEqual(["cortex", "personal"]);
    expect(b.read("personal/manifest.json")).toMatchObject({ machineName: "cortex", board: { name: "Personal" } });
    const { commits: history } = await b.s.json<BackupHistory>(`${BACKUPS_PATH}/history?folder=cortex`);
    expect(history.map((c) => c.subject)).toEqual(["Back up: 1 added", "Back up board: 1 added"]);
  });

  it("takes the first board's of two repositories, and leaves the other as it is on GitHub", async () => {
    const old = await before(([main, personal]) => [
      { board: personal!, repository: "kay/personal", folder: "home" },
      { board: main!, repository: REPO, folder: "cortex" },
    ]);
    const other = git(old.github.folderOf("kay/personal"), "rev-parse", "main");
    const b = await old.start();
    expect((await b.view()).repository?.name).toBe(REPO);
    expect(b.warnings.join("\n")).toContain("Personal isn't backed up to kay/personal any more");
    for (const board of [old.main, old.personal]) expect(leftOf(b.s, board)).toEqual(NOTHING);
    expect((await b.run()).status.lastError).toBeNull();
    expect(b.folders()).toEqual(["cortex", "personal"]);
    expect(git(old.github.folderOf("kay/personal"), "rev-parse", "main")).toBe(other);
  });

  it("keeps each board's folder in the repository they shared, and finds one when the first has none", async () => {
    const shared = await before(([main, personal]) => [
      { board: main!, repository: REPO, folder: "cortex" },
      { board: personal!, repository: REPO, folder: "cortex-personal" },
    ]);
    const b = await shared.start();
    expect((await b.run()).status.lastError).toBeNull();
    expect(b.folders()).toEqual(["cortex", "cortex-personal"]);

    const second = await before(([, personal]) => [{ board: personal!, repository: REPO, folder: "home" }]);
    const next = await second.start();
    expect((await next.view()).repository?.name).toBe(REPO);
    expect((await next.run()).status.lastError).toBeNull();
    expect(next.folders()).toEqual(["home", "main"]);
  });

  it("keeps the clone of a board whose last backup never got to GitHub, and says where", async () => {
    // In a repository of its own, and in the one that goes on.
    for (const repository of ["kay/personal", REPO]) {
      const old = await before(([main, personal]) => [
        { board: main!, repository: REPO, folder: "cortex" },
        { board: personal!, repository, folder: "home" },
      ]);
      const { homeDir } = boardConfig(old.s.config, { id: old.personal.id, first: false });
      const clone = join(homeDir, "backup");
      const as = ["-c", "user.name=Kay", "-c", "user.email=kay@localhost"];
      git(clone, ...as, "commit", "--quiet", "--allow-empty", "-m", "Made offline");
      const last = git(clone, "rev-parse", "HEAD");

      const b = await old.start();
      const kept = join(b.s.config.homeDir, UNPUSHED_FOLDER, old.personal.id);
      expect(leftOf(b.s, old.personal)).toEqual(NOTHING);
      expect(git(kept, "rev-parse", "HEAD")).toBe(last);
      expect(existsSync(join(kept, "home", "manifest.json"))).toBe(true);
      expect(b.warnings.join("\n")).toContain(`never got to GitHub: they are kept in ${kept}`);
      expect((await b.run()).status.lastError).toBeNull();
      await b.s.stop();
    }
  });

  it("keeps a clone git can't read, and drops one GitHub has all of", async () => {
    const old = await before(([main, personal]) => [
      { board: main!, repository: REPO, folder: "cortex" },
      { board: personal!, repository: REPO, folder: "home" },
    ]);
    const { homeDir } = boardConfig(old.s.config, { id: old.personal.id, first: false });
    rmSync(join(homeDir, "backup", ".git", "HEAD"));
    const b = await old.start();
    expect(existsSync(join(b.s.config.homeDir, UNPUSHED_FOLDER, old.personal.id, "home"))).toBe(true);
    await b.s.stop();

    const pushed = await before(([main, personal]) => [
      { board: main!, repository: REPO, folder: "cortex" },
      { board: personal!, repository: REPO, folder: "home" },
    ]);
    const next = await pushed.start();
    expect(leftOf(next.s, pushed.personal)).toEqual(NOTHING);
    expect(existsSync(join(next.s.config.homeDir, UNPUSHED_FOLDER))).toBe(false);
  });

  it("does it once, and does nothing where no board had one", async () => {
    const old = await before(() => []);
    const b = await old.start();
    expect((await b.view()).repository).toBeNull();
    expect(b.s.host.store.settings.get("boardBackupsTaken")).toBe(true);
  });

  it("leaves a board it can't read as it is, and takes its backup over once it can", async () => {
    const old = await before(([, personal]) => [{ board: personal!, repository: REPO, folder: "home" }]);
    const { dbPath } = old;
    const bytes = readFileSync(dbPath);
    writeFileSync(dbPath, "not a database".repeat(1000));
    const b = await old.start();
    // Asking how it is doing, as the page and the schedule do, decides nothing.
    expect(await b.view()).toMatchObject({ repository: null });
    expect(b.s.host.store.settings.get("boardBackupsTaken")).toBeFalsy();
    await b.s.stop();

    writeFileSync(dbPath, bytes);
    const next = await old.start();
    expect((await next.view()).repository).toMatchObject({ name: REPO, keyReadable: true });
    expect((await next.run()).status.lastError).toBeNull();
    expect(next.folders()).toEqual(["home", "main"]);
    expect(leftOf(next.s, old.personal)).toEqual(NOTHING);
  });

  it("says so when the board that couldn't be read had the backup that stops", async () => {
    const old = await before(([main, personal]) => [
      { board: main!, repository: REPO, folder: "cortex" },
      { board: personal!, repository: "kay/personal", folder: "home" },
    ]);
    const { dbPath } = old;
    const bytes = readFileSync(dbPath);
    writeFileSync(dbPath, "not a database".repeat(1000));
    const b = await old.start();
    expect((await b.view()).repository?.name).toBe(REPO);
    await b.s.stop();
    writeFileSync(dbPath, bytes);
    const next = await old.start();
    expect(next.warnings.join("\n")).toContain("Personal isn't backed up to kay/personal any more");
    expect((await next.view()).repository?.name).toBe(REPO);
    expect(leftOf(next.s, old.personal)).toEqual(NOTHING);
  });

  it("starts though one board's backup can't be stopped, and tries that again", async () => {
    const old = await before(([main, personal]) => [
      { board: main!, repository: REPO, folder: "cortex" },
      { board: personal!, repository: REPO, folder: "home" },
    ]);
    const { dbPath } = old;
    const change = (sql: string) => {
      const db = openDatabase(dbPath);
      db.exec(sql);
      db.close();
    };
    change(`CREATE TRIGGER stuck BEFORE DELETE ON settings WHEN OLD.key = 'backupEnabled'
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    const b = await old.start();
    expect(b.warnings.join("\n")).toContain("couldn't stop the backup Personal had of its own: disk I/O error");
    expect((await b.view()).repository?.name).toBe(REPO);
    expect(leftOf(b.s, old.main)).toEqual(NOTHING);
    expect(leftOf(b.s, old.personal).secrets).toContain("backup-key");
    await b.s.stop();
    change("DROP TRIGGER stuck");
    const next = await old.start();
    expect(leftOf(next.s, old.personal)).toEqual(NOTHING);
    expect((await next.run()).status.lastError).toBeNull();
    expect(next.folders()).toEqual(["cortex", "home"]);
  });

  it("keeps a key it can't read for the next start, until the owner has replaced it", async () => {
    const old = await before(([main]) => [{ board: main!, repository: REPO, folder: "cortex" }], "x".repeat(40));
    const b = await old.start();
    expect((await b.view()).repository).toMatchObject({ name: REPO, keyReadable: false });
    expect(leftOf(b.s, old.main)).toMatchObject({ settings: [], secrets: ["backup-key"] });
    expect((await b.run()).status.lastError).toContain("no key for GitHub");

    // The host has its old cookie secret back: the key opens.
    await b.s.stop();
    const right = await backupServer({
      github: old.github,
      config: { ...b.s.config, signIn: { ...LOCAL_SIGN_IN, cookieSecret: "x".repeat(40) } },
    });
    expect((await right.view()).repository).toMatchObject({ keyReadable: true });
    expect((await right.run()).status.lastError).toBeNull();
    expect(leftOf(right.s, old.main)).toEqual(NOTHING);
  });
});

describe("a folder a board was given before the update", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("doesn't count as a backup when its first push never worked", async () => {
    const old = await before(([main, personal]) => [
      { board: main!, repository: REPO, folder: "cortex" },
      { board: personal!, repository: REPO, folder: "home", neverPushed: true },
    ]);
    const b = await old.start();
    expect(await b.view()).toMatchObject({ boards: 1, waiting: 1 });
    await b.s.stop();
    const bytes = readFileSync(old.dbPath);
    writeFileSync(old.dbPath, "not a database".repeat(1000));
    old.github.removeKeys();
    const next = await old.start();
    const failed = await next.run();
    expect(failed.status.lastError).toContain("Permission denied");
    expect(failed).toMatchObject({ boards: 1, unread: [{ name: "Personal", saved: false }] });
    await next.s.stop();

    // Once a backup works it is there, in a folder named as any new board's.
    writeFileSync(old.dbPath, bytes);
    const works = await old.start();
    await works.connect();
    expect(await works.view()).toMatchObject({ boards: 2, waiting: 0, status: { lastError: null } });
    expect(works.folders()).toEqual(["cortex", "personal"]);
  });

  it("doesn't count when it is another board's on GitHub, or the clone is of another repository", async () => {
    const old = await before(([main, personal]) => [
      { board: main!, repository: REPO, folder: "cortex" },
      { board: personal!, repository: REPO, folder: "home" },
    ]);
    const { homeDir } = boardConfig(old.s.config, { id: old.personal.id, first: false });
    git(join(homeDir, "backup"), "remote", "set-url", "origin", "git@github.com:kay/before.git");
    const db = openDatabase(boardConfig(old.s.config, { id: old.main.id, first: true }).dbPath);
    createRepos(db).settings.set("instanceId", "another");
    db.close();
    expect(await (await old.start()).view()).toMatchObject({ boards: 0, waiting: 2 });
  });
});

describe("a repository taken over that isn't known to be private", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  const HOUR = 60 * 60_000;
  /** Main's own backup was in REPO, and `then` says how GitHub is at the first start after the update. */
  const taken = async (then: (github: Github) => void) => {
    const old = await before(([main]) => [{ board: main!, repository: REPO, folder: "cortex" }]);
    then(old.github);
    let at = Date.parse("2026-12-01T09:00:00.000Z");
    const overrides = { now: () => new Date(at) };
    const tip = () => git(old.github.folderOf(REPO), "rev-parse", "main");
    const was = tip();
    return {
      ...old,
      b: await old.start(overrides),
      pass: (ms: number) => (at += ms),
      sent: () => tip() !== was,
    };
  };
  const goOn = (b: { post: <T>(path: string, json?: unknown) => Promise<T> }, evenIf: string) =>
    b.post<Backups>("run", { evenIf });

  it("gets nothing while it is public, by the hour, on Back up now or after a restart, until its owner goes on", async () => {
    const { b, github, sent, pass } = await taken((g) => g.makePublic(REPO));
    /** The run the schedule starts by itself, soon after the server does. */
    const byItself = async (s: BoardsServer) => {
      const backup = s.host.backup!;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      try {
        backup.start();
        vi.advanceTimersByTime(20_000);
        expect(backup.view().status.running).toBe(true);
      } finally {
        backup.stop();
        vi.useRealTimers();
      }
      await vi.waitFor(() => expect(backup.view().status.running).toBe(false));
    };
    await byItself(b.s);
    expect(sent()).toBe(false);
    const held = { repository: { name: REPO, held: "public" }, boards: 1, waiting: 1 };
    expect(await b.view()).toMatchObject(held);
    expect((await b.view()).status).toMatchObject({ lastSuccessAt: null, failingSince: "2026-12-01T09:00:00.000Z" });
    expect(await b.run()).toMatchObject(held);
    // That GitHub might not say is less than what it does say.
    expect(await goOn(b, "unknown")).toMatchObject(held);

    const s = await b.s.restart();
    const again = backupsOf(s, github);
    expect(await again.view()).toMatchObject(held);
    pass(25 * HOUR);
    await byItself(s);
    expect(sent()).toBe(false);
    // As with any backup that hasn't worked for a day.
    const notices = () =>
      s.host
        .readable()
        .flatMap(({ ctx }) => ctx.services.notifications.list({ kind: "backup_notice" }).items)
        .filter((n) => n.readAt === null);
    expect(notices()).toHaveLength(2);
    expect(notices()[0]!.body).toContain(
      `has been paused since 1 December. The repository ${REPO} is public, so nothing is sent there`,
    );
    // The board's own backup had worked, though when isn't known.
    expect(notices()[0]!.body).not.toContain("None has worked yet");

    expect(await goOn(again, "public")).toMatchObject({
      repository: { held: null },
      status: { lastError: null, failingSince: null },
      boards: 2,
    });
    expect(again.folders()).toEqual(["cortex", "personal"]);
    expect(notices()).toEqual([]);
    // Settled: nobody is asked again.
    addTask(s, (await s.list())[0]!, "Later");
    expect(await again.run()).toMatchObject({ repository: { held: null, public: true }, status: { lastError: null } });
  });

  it("goes on by itself once it is private", async () => {
    const { b, github, sent } = await taken((g) => g.makePublic(REPO));
    expect((await b.run()).repository?.held).toBe("public");
    github.makePrivate(REPO);
    expect(await b.run()).toMatchObject({ repository: { held: null }, status: { lastError: null } });
    expect(sent()).toBe(true);
  });

  it("is held while GitHub doesn't say, and an answer to that doesn't cover a public one", async () => {
    const { b, github, sent } = await taken((g) => g.keepSilent(true));
    expect((await b.run()).repository?.held).toBe("unknown");
    // They go on, but nothing gets there, and by the next run GitHub says that it is public.
    const keysBack = github.removeKeys();
    expect(await goOn(b, "unknown")).toMatchObject({ repository: { held: null } });
    github.keepSilent(false);
    github.makePublic(REPO);
    expect((await b.run()).repository?.held).toBe("public");
    // Known to be public, it stays that when GitHub doesn't say again, though git works: also after a restart.
    keysBack();
    github.keepSilent(true);
    expect((await b.run()).repository?.held).toBe("public");
    const again = backupsOf(await b.s.restart(), github);
    expect((await again.run()).repository?.held).toBe("public");
    expect((await goOn(again, "unknown")).repository?.held).toBe("public");
    expect(sent()).toBe(false);
    expect(await goOn(again, "public")).toMatchObject({ repository: { held: null }, status: { lastError: null } });
    expect(sent()).toBe(true);

    const other = await taken((g) => g.keepSilent(true));
    expect(await other.b.run()).toMatchObject({ repository: { held: "unknown" } });
    expect(await goOn(other.b, "unknown")).toMatchObject({ repository: { held: null }, status: { lastError: null } });
    expect(other.sent()).toBe(true);
  });

  it("is let go of for a private one, or without a backup at all", async () => {
    const { b, github, sent } = await taken((g) => g.makePublic(REPO));
    await b.run();
    github.createRepository("kay/private");
    expect(await b.connect("kay/private")).toMatchObject({
      repository: { name: "kay/private", held: null },
      status: { lastError: null },
      boards: 2,
    });
    expect(sent()).toBe(false);

    const off = await taken((g) => g.makePublic(REPO));
    await off.b.run();
    await off.b.s.request(`${BACKUPS_PATH}/repository`, { method: "DELETE" });
    expect(await off.b.view()).toMatchObject({ repository: null, status: { lastError: null } });
    expect(off.sent()).toBe(false);
  });
});
