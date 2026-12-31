import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKUPS_PATH,
  BRAND,
  type Backups,
  type ConnectBackupInput,
  type DeployKey,
  type ListedBoard,
} from "@repo/contracts";
import type { Config } from "../config.ts";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import { boardsServer, stopServers, type BoardsServer } from "./boards.ts";
import { createGithubSsh } from "./fakeGithubSsh.ts";
import { testEnv } from "./gitEnv.ts";
import { removeFolder } from "./removeFolder.ts";
import { LOCAL_SIGN_IN } from "./serverConfig.ts";

// A Cortex with real git and a GitHub of the test's own, for what the backup of all its boards does.

export const REPO = "kay/board-backup";
type Github = ReturnType<typeof createGithubSsh>;

const dirs: string[] = [];
export const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-backups-`));
  dirs.push(dir);
  return dir;
};
export async function endBackups(): Promise<void> {
  await stopServers();
  // git tidies a repository in the background after a push, and may still write in it.
  for (const dir of dirs.splice(0)) await removeFolder(dir);
}

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: testEnv() }).trim();

/** Commits a folder's contents to a repository of the test's GitHub, as somebody else's push. */
export function pushTo(github: Github, repository: string, fill: (work: string) => void, message = "Other"): void {
  const work = join(tempDir(), "work");
  git(tempDir(), "clone", "--quiet", github.folderOf(repository), work);
  fill(work);
  git(work, "add", "-A");
  git(work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", message);
  git(work, "push", "--quiet", "origin", "HEAD:main");
}

export async function backupServer(
  opts: { github?: Github; config?: Partial<Config>; overrides?: IntegrationOverrides } = {},
) {
  const github = opts.github ?? createGithubSsh(tempDir());
  const warnings: string[] = [];
  const s = await boardsServer(
    { signIn: LOCAL_SIGN_IN, ...opts.config },
    {
      backupSsh: github.ssh,
      backupFetch: github.fetch,
      log: { warn: (line: string) => warnings.push(line), info: () => {} },
      ...opts.overrides,
    },
  );
  return { github, warnings, ...backupsOf(s, github) };
}

/** What a test asks of a server's backup, as the page does. */
export function backupsOf(s: BoardsServer, github: Github) {
  const post = <T>(path: string, json: unknown = {}) => s.json<T>(`${BACKUPS_PATH}/${path}`, { method: "POST", json });
  const remote = (repository = REPO) => github.folderOf(repository);
  return {
    s,
    post,
    view: () => s.json<Backups>(BACKUPS_PATH),
    run: () => post<Backups>("run"),
    /** Connects a repository as the dialog does, its key pasted into GitHub in between. */
    async connect(repository = REPO, evenIf: ConnectBackupInput["evenIf"] = null): Promise<Backups> {
      const { publicKey } = await post<DeployKey>("key", { repository });
      github.addKey(repository, publicKey);
      return post<Backups>("connect", { publicKey, evenIf });
    },
    files: (repository = REPO) => git(remote(repository), "ls-tree", "-r", "--name-only", "main").split("\n"),
    folders: (repository = REPO) =>
      git(remote(repository), "ls-tree", "-d", "--name-only", "main").split("\n").filter(Boolean).toSorted(),
    log: (repository = REPO) => git(remote(repository), "log", "--format=%s", "main").split("\n"),
    read: (path: string, repository = REPO) =>
      JSON.parse(git(remote(repository), "show", `main:${path}`)) as Record<string, unknown>,
  };
}

export const contextOf = (s: BoardsServer, { id }: Pick<ListedBoard, "id">) =>
  s.host.readable().find((board) => board.id === id)!.ctx;

export function addTask(s: BoardsServer, board: Pick<ListedBoard, "id">, title: string) {
  const { projects, tasks } = contextOf(s, board).services;
  const project =
    projects.list().find((p) => p.title === "Alpha") ??
    projects.create({ title: "Alpha", repository: "https://github.com/acme/alpha" });
  return tasks.create({ projectId: project.id, title });
}
