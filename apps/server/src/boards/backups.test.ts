import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOARDS_PATH,
  CLOUD_BACKUPS_PATH,
  boardMachineName,
  type AppSettings,
  type BackupCommit,
  type BackupMachine,
  type BackupStatus,
  type BoardSnapshot,
  type CloudBackups,
  type DeployKey,
  type ListedBoard,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../config.ts";
import type { IntegrationOverrides } from "../integrations/index.ts";
import type { SignInConfig } from "../signInConfig.ts";
import { boardsServer as startBoards, stopServers, type BoardsServer } from "../test/boards.ts";
import { createGithubSsh } from "../test/fakeGithubSsh.ts";
import { testEnv } from "../test/gitEnv.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";

/** `local` sign-in, as the Cortex on this computer has it: a page of its own needs no credential there (ADR 0041). */
const LOCAL_SIGN_IN: SignInConfig = {
  provider: { kind: "local" },
  ownerEmail: "",
  origin: null,
  cookieSecret: "a cookie secret that only tests use",
};
/** The boards of a Cortex on this computer, which its own pages reach as the owner. */
const boardsServer = (given: Partial<Config> = {}, overrides?: IntegrationOverrides) =>
  startBoards({ signIn: LOCAL_SIGN_IN, ...given }, overrides);

// Every board backs up to a folder of its own (docs/features/backup.md#several-boards), also in one repo: on a Cortex,
// the repository its deploy key is for.

const dirs: string[] = [];
afterEach(async () => {
  await stopServers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: testEnv(),
  }).trim();

const REPO = "kay/board-backup";

/** A Cortex whose boards back up to `REPO` on a GitHub of the test's, which `remote` is the folder of. */
async function withRemote() {
  const root = mkdtempSync(join(tmpdir(), "boards-backup-"));
  dirs.push(root);
  const github = createGithubSsh(root);
  github.createRepository(REPO);
  const remote = github.folderOf(REPO);
  const s = await boardsServer({}, { backupSsh: github.ssh, backupFetch: github.fetch });
  await s.json("/api/settings", {
    method: "PATCH",
    json: { machineName: "laptop" },
  });
  const backUp = async (board: ListedBoard): Promise<BackupStatus> => {
    // As the dialog does: the key it offers pasted into the repository's deploy keys, then the folder it suggests.
    const key = await s.json<DeployKey>(`${at(board)}${CLOUD_BACKUPS_PATH}/key`, {
      method: "POST",
      json: { repository: REPO },
    });
    github.addKey(REPO, key.publicKey);
    return s.json<BackupStatus>(`${at(board)}${CLOUD_BACKUPS_PATH}/connect`, {
      method: "POST",
      json: { machineName: key.machineName },
    });
  };
  return {
    s,
    remote,
    backUp,
    folders: () => git(remote, "ls-tree", "-d", "--name-only", "HEAD").split("\n").toSorted(),
  };
}

const at = ({ id }: ListedBoard) => `/b/${id}`;
const servicesOf = (s: BoardsServer, { id }: ListedBoard) => s.host.readable().find((b) => b.id === id)!.ctx.services;

function addTask(s: BoardsServer, board: ListedBoard, title: string) {
  const { projects, tasks } = servicesOf(s, board);
  const project = projects.list().find((p) => p.title === "Alpha") ?? projects.create({ title: "Alpha" });
  return tasks.create({ projectId: project.id, title });
}

describe("the git backup of several boards", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("names a board's folder after the first board's machine and the board", () => {
    const named = (name: string) => boardMachineName("laptop", { id: "k3f9x2ab", name });
    expect(named("Personal")).toBe("laptop-personal");
    expect(named("Café & Co.")).toBe("laptop-cafe-co");
    expect(named("日本")).toBe("laptop-k3f9x2ab");
    const long = boardMachineName("m".repeat(64), {
      id: "k3f9x2ab",
      name: "Personal",
    });
    expect(long).toHaveLength(64);
    expect(long).toMatch(/m-personal$/);
  });

  it("keeps each board in a folder and history of its own, an archived and a deleted one too", async () => {
    const { s, remote, folders, backUp } = await withRemote();
    const [main] = (await s.list()) as [ListedBoard];
    const [personal, old, gone] = [await s.add("Personal"), await s.add("Old work"), await s.add("Gone")];
    for (const [board, title] of [
      [main, "Ship it"],
      [personal, "Buy milk"],
      [old, "File it"],
      [gone, "Drop it"],
    ] as const) {
      addTask(s, board, title);
      expect((await backUp(board)).lastError).toBeNull();
    }
    expect(folders()).toEqual(["laptop", "laptop-gone", "laptop-old-work", "laptop-personal"]);

    for (const board of [old, gone]) await s.json(`${BOARDS_PATH}/${board.id}/archive`, { method: "POST" });
    const deleted = await s.request(`${BOARDS_PATH}/${gone.id}`, {
      method: "DELETE",
      json: { name: "Gone" },
    });
    expect(deleted.ok).toBe(true);
    addTask(s, personal, "Buy bread");
    await s.json(`${at(personal)}/api/backup/run`, {
      method: "POST",
      json: {},
    });

    // What a deleted board backed up stays, and no other board's run touched it.
    expect(folders()).toContain("laptop-gone");
    const history = async (board: ListedBoard) =>
      (await s.json<BackupCommit[]>(`${at(board)}/api/backup/history`)).map((c) => c.subject);
    expect(await history(personal)).toEqual(["Back up board: 1 added", "Back up board: 1 added"]);
    expect(await history(main)).toEqual(["Back up board: 1 added"]);
    expect(await history(old)).toEqual(["Back up board: 1 added"]);
    // A commit from before this board's folder was made holds nothing of it, however alike the manifests are.
    const root = git(remote, "rev-list", "--max-parents=0", "HEAD");
    const diff = await s.request(`${at(personal)}/api/backup/diff?commit=${root}`);
    expect(await diff.text()).toContain("has no backup of");
    const machines = await s.json<BackupMachine[]>(`${at(personal)}/api/backup/machines`);
    expect(machines.filter((m) => m.current).map((m) => m.folder)).toEqual(["laptop-personal"]);
  });

  it("restores a board from its own folder, and leaves the others as they are", async () => {
    const { s, backUp } = await withRemote();
    const [main] = (await s.list()) as [ListedBoard];
    const personal = await s.add("Personal");
    addTask(s, main, "Ship it");
    const milk = addTask(s, personal, "Buy milk");
    for (const board of [main, personal]) await backUp(board);

    servicesOf(s, personal).tasks.update(milk.id, { title: "Buy oat milk" }, "user");
    addTask(s, main, "Added since");
    await s.json(`${at(personal)}/api/backup/restore-board`, {
      method: "POST",
      json: { confirm: "RESTORE" },
    });
    expect(servicesOf(s, personal).tasks.summary(milk.id).title).toBe("Buy milk");
    expect((await s.json<BoardSnapshot>("/api/board")).tasks.map((t) => t.title).toSorted()).toEqual([
      "Added since",
      "Ship it",
    ]);
    // Its name in the repo, and where it backs up to, survived.
    expect(await s.json<AppSettings>(`${at(personal)}/api/settings`)).toMatchObject({
      machineName: "laptop-personal",
      backupRemote: `git@github.com:${REPO}.git`,
    });
  });

  it("offers a new board the repo another one is backed up to", async () => {
    const { s, backUp } = await withRemote();
    const [main] = (await s.list()) as [ListedBoard];
    await backUp(main);
    const personal = await s.add("Personal");
    expect(await s.json<CloudBackups>(`${at(personal)}${CLOUD_BACKUPS_PATH}`)).toMatchObject({
      repository: null,
      otherBoardsRepository: REPO,
    });
    const key = () =>
      s.json<DeployKey>(`${at(personal)}${CLOUD_BACKUPS_PATH}/key`, {
        method: "POST",
        json: { repository: REPO },
      });
    expect((await key()).machineName).toBe("laptop-personal");
    await s.json(`${BOARDS_PATH}/${personal.id}`, {
      method: "PATCH",
      json: { name: "Home" },
    });
    expect((await key()).machineName).toBe("laptop-home");
  });
});
