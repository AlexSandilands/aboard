import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKUPS_PATH, type BackupHistory, type ListedBoard } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { boardConfig } from "../boards/folders.ts";
import { openDatabase, transaction, type Db } from "../db/database.ts";
import { createRepos } from "../db/repos/index.ts";
import { createKeyPair } from "../integrations/backup/deployKey.ts";
import { BOARD_SECRETS_SALT, createSealedStore } from "../services/access/secrets.ts";
import { writeDumpDir } from "../services/backup/files.ts";
import { writeRepoIndex } from "../services/backup/repo.ts";
import { addTask, backupServer, contextOf, endBackups, git, pushTo, REPO } from "../test/backups.ts";
import type { BoardsServer } from "../test/boards.ts";
import type { createGithubSsh } from "../test/fakeGithubSsh.ts";
import { LOCAL_SIGN_IN } from "../test/serverConfig.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { UNPUSHED_FOLDER } from "./takeOver.ts";

// The first start after each board had a backup of its own (docs/features/backup.md#from-a-backup-of-each-board).

afterEach(endBackups);

type Github = ReturnType<typeof createGithubSsh>;
interface Own {
  board: ListedBoard;
  repository: string;
  folder: string;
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
function ownBackup(s: BoardsServer, github: Github, { board, repository, folder }: Own, cookieSecret?: string): void {
  const ctx = contextOf(s, board);
  const { dbPath, homeDir } = configOf(s, board);
  const dump = ctx.services.backup.dump();
  dump.manifest = { ...dump.manifest, instanceId: ctx.instanceId, machineName: folder };
  pushTo(
    github,
    repository,
    (work) => {
      mkdirSync(join(work, folder));
      writeDumpDir(join(work, folder), dump);
      writeRepoIndex(work);
    },
    "Back up board: 1 added",
  );
  git(homeDir, "clone", "--quiet", github.folderOf(repository), join(homeDir, "backup"));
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
    start: () => backupServer({ github: b.github, config: b.s.config }),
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
