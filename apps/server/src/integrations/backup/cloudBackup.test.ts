import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deployKeyFailure,
  BRAND,
  CLOUD_BACKUPS_PATH,
  type BackupStatus,
  type CloudBackups,
  type DeployKey,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGithubSsh } from "../../test/fakeGithubSsh.ts";
import { testEnv } from "../../test/gitEnv.ts";
import { createTestHarness, TEST_SIGN_IN } from "../../test/harness.ts";
import { signInBrowser } from "../../test/signIn.ts";
import { PROCESS_TEST_TIMEOUT } from "../../test/timeouts.ts";
import { isPublic } from "./cloudBackup.ts";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-cloudbackup-`));
  dirs.push(dir);
  return dir;
};
const open: Array<{ db: { close(): void } }> = [];
afterEach(() => {
  // The database has to be closed before Windows lets its folder go.
  for (const { db } of open.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const REPO = "kay/board-backup";

/** A board in the cloud with its data in `dataDir`, and the GitHub its backup goes to. */
function setup(opts: { github?: ReturnType<typeof createGithubSsh>; dataDir?: string; cookieSecret?: string } = {}) {
  const github = opts.github ?? createGithubSsh(tempDir());
  const dataDir = opts.dataDir ?? tempDir();
  const warnings: string[] = [];
  const h = createTestHarness({
    role: "cortex",
    dbPath: join(dataDir, "data.sqlite"),
    attachmentsDir: join(dataDir, "attachments"),
    ...(opts.cookieSecret ? { signIn: { ...TEST_SIGN_IN, cookieSecret: opts.cookieSecret } } : {}),
    integrations: {
      backupSsh: github.ssh,
      backupFetch: github.fetch,
      log: { warn: (line: string) => warnings.push(line) },
    },
  });
  open.push(h);
  /** Connects the repository as the dialog does, its key pasted in between. */
  const connect = async (machineName = "cortex", repository = REPO) => {
    const key = h.integrations.backupDeployKey(repository);
    github.addKey(repository, key.publicKey);
    return h.integrations.connectCloudBackup(machineName);
  };
  return { ...h, github, dataDir, warnings, connect, clone: join(dataDir, "backup") };
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: testEnv() });
const filesOn = (github: ReturnType<typeof createGithubSsh>, repository = REPO) =>
  git(github.folderOf(repository), "ls-tree", "-r", "--name-only", "main").trim().split("\n");

describe("a cloud server's GitHub backup", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("makes a key, checks it and pushes the board with it", async () => {
    const { github, integrations, services, connect, clone } = setup();
    github.createRepository(REPO);
    const project = services.projects.create({ title: "Alpha", repository: "https://github.com/acme/alpha" });
    const task = services.tasks.create({ projectId: project.id, title: "Feature" });
    expect(integrations.cloudBackups().repository).toBeNull();

    const key = integrations.backupDeployKey(`https://github.com/${REPO}`);
    expect(key).toMatchObject({
      repository: REPO,
      keysUrl: `https://github.com/${REPO}/settings/keys`,
      machineName: "cortex",
    });
    expect(key.publicKey).toMatch(/^ssh-ed25519 \S+ \S+$/);
    // Opening the dialog again doesn't make the pasted key worthless.
    expect(integrations.backupDeployKey(REPO).publicKey).toBe(key.publicKey);

    const status = await connect();
    expect(status).toMatchObject({ lastError: null });
    expect(status.lastSuccessAt).toBe(status.lastRunAt);
    expect(filesOn(github)).toContainEqual(expect.stringMatching(/^cortex\/tasks\/.+\.json$/));
    expect(existsSync(join(clone, ".git"))).toBe(true);
    expect(integrations.cloudBackups().repository).toEqual({
      name: REPO,
      url: `https://github.com/${REPO}`,
      keysUrl: `https://github.com/${REPO}/settings/keys`,
      keyReadable: true,
      public: false,
    });
    expect(services.settings.get()).toMatchObject({ backupEnabled: true, machineName: "cortex" });

    // History and restore read the clone like at home.
    services.tasks.update(task.id, { title: "Renamed" }, "user");
    expect(await integrations.backupHistory()).toHaveLength(1);
    expect((await integrations.backupDiff({})).tasks).toMatchObject([{ taskId: task.id, change: "changed" }]);
    await integrations.restoreBackupTasks({ numbers: [task.number], force: true }, "test");
    expect(services.tasks.summary(task.id).title).toBe("Feature");
  });

  it("tells a missing key, one without write access and a wrong repository apart", async () => {
    const { github, integrations } = setup();
    github.createRepository(REPO, { public: true });
    const { publicKey } = integrations.backupDeployKey(REPO);
    expect(await integrations.checkBackupDeployKey()).toMatchObject({ status: "key_missing", public: true });
    await expect(integrations.connectCloudBackup("cortex")).rejects.toThrow("Permission denied");

    github.addKey(REPO, publicKey, { readOnly: true });
    expect(await integrations.checkBackupDeployKey()).toMatchObject({ status: "read_only", content: null });

    github.addKey("kay/other", publicKey);
    expect(await integrations.checkBackupDeployKey()).toMatchObject({ status: "not_found" });

    github.addKey(REPO, publicKey);
    expect(await integrations.checkBackupDeployKey()).toEqual({
      status: "ready",
      message: null,
      content: "empty",
      machines: [],
      public: true,
    });
    // Checking pushes nothing.
    expect(git(github.folderOf(REPO), "branch", "--all").trim()).toBe("");
  });

  it("refuses a repository with something else in it", async () => {
    const { github, integrations, connect } = setup();
    github.createRepository(REPO);
    const work = tempDir();
    git(work, "init", "--quiet", "--initial-branch=main");
    writeFileSync(join(work, "app.js"), "");
    git(work, "add", "-A");
    git(work, "-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "--quiet", "-m", "App");
    git(work, "push", "--quiet", github.folderOf(REPO), "main");
    await expect(connect()).rejects.toThrow("holds something else");
    expect(integrations.cloudBackups().repository).toBeNull();
  });

  it("gives each board a folder of its own in a shared repository", async () => {
    const first = setup();
    first.github.createRepository(REPO);
    await first.connect("cortex");
    const second = setup({ github: first.github });
    await expect(second.connect("Cortex")).rejects.toThrow("already has a folder cortex");
    expect((await second.connect("second")).lastError).toBeNull();
    expect((await first.integrations.runBackup()).lastError).toBeNull();
    const folders = new Set(filesOn(first.github).map((path) => path.split("/")[0]));
    expect([...folders].toSorted((a, b) => a!.localeCompare(b!))).toEqual(["backup.json", "cortex", "second"]);
  });

  it("is the same board after a restore on an empty volume", async () => {
    const first = setup();
    first.github.createRepository(REPO);
    await first.connect();
    first.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const volume = tempDir();
    // What the bucket has: the database, not the files beside it.
    first.db.exec(`VACUUM INTO '${join(volume, "data.sqlite").replaceAll("'", "''")}'`);
    const second = setup({ github: first.github, dataDir: volume });
    expect(second.instanceId).toBe(first.instanceId);
    expect(await second.integrations.runBackup()).toMatchObject({ lastError: null });
    expect(await second.integrations.backupMachines()).toMatchObject([{ folder: "cortex", current: true }]);
  });

  it("says when the cookie secret changed, and goes on with a new key", async () => {
    const first = setup();
    first.github.createRepository(REPO);
    await first.connect();
    open.splice(open.indexOf(first), 1);
    first.db.close();

    const second = setup({
      github: first.github,
      dataDir: first.dataDir,
      cookieSecret: "another-cookie-secret-".repeat(2),
    });
    expect(second.integrations.cloudBackups().repository).toMatchObject({ name: REPO, keyReadable: false });
    const failed = await second.integrations.runBackup();
    expect(failed.lastError).toContain("cookie secret changed");
    // From the clone: when the remote last got one.
    expect(failed.lastSuccessAt).not.toBeNull();

    expect((await second.connect()).lastError).toBeNull();
    expect(second.integrations.cloudBackups().repository).toMatchObject({ keyReadable: true });
  });

  it("keeps the key in use until the next one works", async () => {
    const { github, integrations, connect } = setup();
    github.createRepository(REPO);
    await connect();
    integrations.backupDeployKey(REPO);
    await expect(integrations.connectCloudBackup("cortex")).rejects.toThrow("Permission denied");
    expect((await integrations.runBackup()).lastError).toBeNull();
  });

  it("reports a backup GitHub refuses, and when the last good one was", async () => {
    const { github, integrations, services, connect } = setup();
    github.createRepository(REPO);
    const good = await connect();
    github.removeKeys();
    services.projects.create({ title: "Beta", repository: "https://github.com/acme/beta" });
    const bad = await integrations.runBackup();
    expect(bad.lastError).toContain("Permission denied (publickey)");
    expect(bad.lastSuccessAt).toBe(good.lastSuccessAt);
  });

  it("moves to another repository, and disconnects", async () => {
    const { github, integrations, connect, clone, services } = setup();
    github.createRepository(REPO);
    github.createRepository("kay/new");
    await connect();
    expect((await connect("cortex", "kay/new")).lastError).toBeNull();
    expect(filesOn(github, "kay/new")).toContain("cortex/manifest.json");
    expect(git(clone, "remote", "get-url", "origin").trim()).toBe("git@github.com:kay/new.git");

    await integrations.disconnectCloudBackup();
    expect(integrations.cloudBackups().repository).toBeNull();
    expect(existsSync(clone)).toBe(false);
    expect(integrations.backupStatus()).toMatchObject({ lastRunAt: null, lastError: null });
    expect(services.settings.get()).toMatchObject({ backupEnabled: false, backupRemote: null });
    expect((await integrations.runBackup()).lastError).toContain("Connect a backup repository first");
    expect(filesOn(github, "kay/new")).toContain("cortex/manifest.json");
  });

  it("fills a repository that was deleted and made again under the same name", async () => {
    const { github, connect } = setup();
    github.createRepository(REPO);
    await connect();
    rmSync(github.folderOf(REPO), { recursive: true, force: true });
    github.createRepository(REPO);
    expect((await connect()).lastError).toBeNull();
    expect(filesOn(github)).toContain("cortex/manifest.json");
  });

  it("has nothing to push, and no error, when an unchanged board is connected again", async () => {
    const { github, integrations, connect } = setup();
    github.createRepository(REPO);
    await connect();
    const before = git(github.folderOf(REPO), "rev-parse", "main");
    await integrations.disconnectCloudBackup();
    const status = await connect();
    expect(status).toMatchObject({ lastError: null, lastPushAt: null });
    expect(status.lastSuccessAt).toBe(status.lastRunAt);
    expect(git(github.folderOf(REPO), "rev-parse", "main")).toBe(before);
  });

  it("never gives the private key away", async () => {
    const { github, db, request, connect, warnings, services, dataDir, ...h } = setup();
    github.createRepository(REPO);
    // A temp folder of this test's own: the system's is shared with every other test run on the machine, whose keys
    // come and go in it while this one looks.
    const temp = tempDir();
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, temp);
    try {
      await connect();
    } finally {
      vi.unstubAllEnvs();
    }
    const { sealed } = db.prepare("SELECT sealed FROM secrets").get() as { sealed: string };
    const answers = await Promise.all(
      [CLOUD_BACKUPS_PATH, "/api/settings", "/api/backup/status", "/api/board"].map(async (path) =>
        (await request(path)).text(),
      ),
    );
    const seen = [...answers, ...warnings, JSON.stringify(services.backup.dump())].join("\n");
    expect(seen).not.toContain("PRIVATE KEY");
    expect(seen).not.toContain(sealed);
    expect(sealed).not.toContain("PRIVATE KEY");
    // Nor left on disk: in the temp folder, or the clone's git config.
    expect(readdirSync(temp).filter((name) => name.startsWith(`${BRAND.id}-key-`))).toEqual([]);
    expect(git(join(dataDir, "backup"), "config", "--list", "--local")).not.toContain("ssh");
    expect(h.integrations.backupStatus().lastError).toBeNull();
  });
});

describe("the routes", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("take the owner from a repository's address to a backup", async () => {
    const h = setup();
    h.github.createRepository(REPO);
    const browser = await signInBrowser(h);
    const post = async (path: string, json: unknown) =>
      browser.request(`${CLOUD_BACKUPS_PATH}/${path}`, { method: "POST", json });
    expect((await post("key", { repository: "https://gitlab.com/kay/board" })).status).toBe(400);
    expect((await post("check", {})).status).toBe(409);
    const key = (await (await post("key", { repository: REPO })).json()) as DeployKey;
    h.github.addKey(REPO, key.publicKey);
    expect(await (await post("check", {})).json()).toMatchObject({ status: "ready" });
    const status = (await (await post("connect", { machineName: "cloud" })).json()) as BackupStatus;
    expect(status.lastError).toBeNull();
    const both = (await (await browser.request(CLOUD_BACKUPS_PATH)).json()) as CloudBackups;
    expect(both).toMatchObject({ bucket: null, repository: { name: REPO } });

    expect((await h.request(`${CLOUD_BACKUPS_PATH}/key`, { method: "POST", json: { repository: REPO } })).status).toBe(
      403,
    );
    for (const json of [{ backupRemote: "git@github.com:else/where.git" }, { backupDir: "/tmp/x" }]) {
      expect((await browser.request("/api/settings", { method: "PATCH", json })).status).toBe(400);
    }
    expect((await browser.request(CLOUD_BACKUPS_PATH, { method: "DELETE" })).status).toBe(200);
    expect(h.integrations.cloudBackups().repository).toBeNull();
  });

  it("aren't there for a machine's runner, whose setup stays as it was", async () => {
    const h = createTestHarness({ role: "runner" });
    expect((await h.request(CLOUD_BACKUPS_PATH)).status).toBe(400);
    const body = { backupDir: "/nonexistent/x", backupRemote: "/nonexistent/y" };
    expect((await h.request("/api/settings", { method: "PATCH", json: body })).status).toBe(200);
  });
});

describe("what GitHub says", () => {
  it.each([
    ["git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.", "key_missing"],
    ["ERROR: The key you are authenticating with has been marked as read only.", "read_only"],
    ["ERROR: Repository not found.", "not_found"],
    ["ssh: Could not resolve hostname github.com: Name does not resolve", "error"],
    ["Host key verification failed.", "error"],
  ])("%s", (message, status) => expect(deployKeyFailure(message)).toBe(status));

  it("about a repository nobody signed in to", async () => {
    const answers = (status: number) => (() => Promise.resolve(new Response("", { status }))) as typeof fetch;
    expect(await isPublic(REPO, answers(200))).toBe(true);
    expect(await isPublic(REPO, answers(401))).toBe(false);
    expect(await isPublic(REPO, answers(503))).toBeNull();
    expect(await isPublic(REPO, () => Promise.reject(new Error("offline")))).toBeNull();
  });
});
