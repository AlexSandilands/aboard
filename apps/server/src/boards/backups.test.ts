import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOARDS_PATH,
  boardMachineName,
  type AppSettings,
  type BackupCommit,
  type BackupMachine,
  type BackupSetupInfo,
  type BackupStatus,
  type BoardSnapshot,
  type ListedBoard,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { defaultRunGit } from "../integrations/backup.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { testEnv } from "../test/gitEnv.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";

// Every board backs up to a folder of its own (docs/features/backup.md#several-boards), also in one repo.

const dirs: string[] = [];
afterEach(async () => {
  await stopServers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: testEnv() }).trim();

async function withRemote() {
  const root = mkdtempSync(join(tmpdir(), "boards-backup-"));
  dirs.push(root);
  const remote = join(root, "remote.git");
  mkdirSync(remote);
  git(remote, "init", "--quiet", "--bare");
  const s = await boardsServer({}, { backupGit: defaultRunGit });
  await s.json("/api/settings", { method: "PATCH", json: { machineName: "laptop" } });
  return { s, root, remote, folders: () => git(remote, "ls-tree", "-d", "--name-only", "HEAD").split("\n").toSorted() };
}

const at = ({ id }: ListedBoard) => `/b/${id}`;
const servicesOf = (s: BoardsServer, { id }: ListedBoard) => s.host.readable().find((b) => b.id === id)!.ctx.services;

function addTask(s: BoardsServer, board: ListedBoard, title: string) {
  const { projects, tasks } = servicesOf(s, board);
  const project = projects.list().find((p) => p.title === "Alpha") ?? projects.create({ title: "Alpha" });
  return tasks.create({ projectId: project.id, title });
}

/** Turns a board's backup on, in the folder its setup offers unless told another, and runs it. */
async function backUp(s: BoardsServer, board: ListedBoard, remote: string, backupDir?: string): Promise<BackupStatus> {
  const info = await s.json<BackupSetupInfo>(`${at(board)}/api/backup/setup-info`);
  await s.json(`${at(board)}/api/settings`, {
    method: "PATCH",
    json: { backupDir: backupDir ?? info.defaultDir, backupRemote: remote },
  });
  return s.json<BackupStatus>(`${at(board)}/api/backup/run`, { method: "POST", json: {} });
}

describe("the git backup of several boards", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("names a board's folder after the first board's machine and the board", () => {
    const named = (name: string) => boardMachineName("laptop", { id: "k3f9x2ab", name });
    expect(named("Personal")).toBe("laptop-personal");
    expect(named("Café & Co.")).toBe("laptop-cafe-co");
    expect(named("日本")).toBe("laptop-k3f9x2ab");
    const long = boardMachineName("m".repeat(64), { id: "k3f9x2ab", name: "Personal" });
    expect(long).toHaveLength(64);
    expect(long).toMatch(/m-personal$/);
  });

  it("keeps each board in a folder and history of its own, an archived and a deleted one too", async () => {
    const { s, remote, folders } = await withRemote();
    const [main] = (await s.list()) as [ListedBoard];
    const [personal, old, gone] = [await s.add("Personal"), await s.add("Old work"), await s.add("Gone")];
    for (const [board, title] of [
      [main, "Ship it"],
      [personal, "Buy milk"],
      [old, "File it"],
      [gone, "Drop it"],
    ] as const) {
      addTask(s, board, title);
      expect((await backUp(s, board, remote)).lastError).toBeNull();
    }
    expect(folders()).toEqual(["laptop", "laptop-gone", "laptop-old-work", "laptop-personal"]);

    for (const board of [old, gone]) await s.json(`${BOARDS_PATH}/${board.id}/archive`, { method: "POST" });
    const deleted = await s.request(`${BOARDS_PATH}/${gone.id}`, { method: "DELETE", json: { name: "Gone" } });
    expect(deleted.ok).toBe(true);
    addTask(s, personal, "Buy bread");
    await s.json(`${at(personal)}/api/backup/run`, { method: "POST", json: {} });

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
    const { s, remote } = await withRemote();
    const [main] = (await s.list()) as [ListedBoard];
    const personal = await s.add("Personal");
    addTask(s, main, "Ship it");
    const milk = addTask(s, personal, "Buy milk");
    for (const board of [main, personal]) await backUp(s, board, remote);

    servicesOf(s, personal).tasks.update(milk.id, { title: "Buy oat milk" }, "user");
    addTask(s, main, "Added since");
    await s.json(`${at(personal)}/api/backup/restore-board`, { method: "POST", json: { confirm: "RESTORE" } });
    expect(servicesOf(s, personal).tasks.summary(milk.id).title).toBe("Buy milk");
    expect((await s.json<BoardSnapshot>("/api/board")).tasks.map((t) => t.title).toSorted()).toEqual([
      "Added since",
      "Ship it",
    ]);
    // Its name in the repo, and where it backs up to, survived.
    expect(await s.json<AppSettings>(`${at(personal)}/api/settings`)).toMatchObject({
      machineName: "laptop-personal",
      backupRemote: remote,
    });
  });

  it("takes turns where two boards were given one folder", async () => {
    const { s, root, remote, folders } = await withRemote();
    const [main] = (await s.list()) as [ListedBoard];
    const personal = await s.add("Personal");
    const shared = join(root, "clone");
    for (const board of [main, personal]) addTask(s, board, board.name);
    const runs = await Promise.all([main, personal].map((board) => backUp(s, board, remote, shared)));
    expect(runs.map((run) => run.lastError)).toEqual([null, null]);
    expect(folders()).toEqual(["laptop", "laptop-personal"]);
    expect(git(remote, "log", "--format=%s", "HEAD").split("\n")).toEqual([
      "Back up board: 1 added",
      "Back up board: 1 added",
    ]);
  });

  it("offers a new board the repo another one is backed up to", async () => {
    const { s, remote } = await withRemote();
    const [main] = (await s.list()) as [ListedBoard];
    await backUp(s, main, remote);
    const personal = await s.add("Personal");
    const info = () => s.json<BackupSetupInfo>(`${at(personal)}/api/backup/setup-info`);
    expect(await info()).toMatchObject({
      backupRemote: null,
      otherBoardsRemote: remote,
      machineName: "laptop-personal",
      machineNameIsDefault: true,
    });
    expect((await info()).defaultDir).toContain(join("boards", personal.id));
    await s.json(`${BOARDS_PATH}/${personal.id}`, { method: "PATCH", json: { name: "Home" } });
    expect((await info()).machineName).toBe("laptop-home");
  });
});
