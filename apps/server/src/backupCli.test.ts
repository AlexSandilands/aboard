import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BOARDS_PATH, BRAND, brandEnv, type BoardSnapshot, type Health } from "@repo/contracts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeServerFile } from "./serverFile.ts";
import { boardsServer } from "./test/boards.ts";
import { LOCAL_SIGN_IN } from "./test/serverConfig.ts";

// `pnpm backup` as a process, beside a cloud server on the same data dir.

const CLI = fileURLToPath(new URL("./backupCli.ts", import.meta.url));
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "backup-cli-test-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

function backup(...args: string[]): Promise<{ code: number | null; out: string }> {
  const kept = Object.entries(process.env).filter(([key]) => !key.startsWith(brandEnv("")));
  const child = spawn(process.execPath, ["--import", "tsx", CLI, ...args], {
    env: {
      ...Object.fromEntries(kept),
      [brandEnv("ROLE")]: "cortex",
      [brandEnv("HOME")]: home,
      [brandEnv("SIGN_IN")]: "stand-in",
    },
    stdio: "pipe",
  });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, out }));
  });
}

it("restores a task of a cloud server only while it is stopped, and says so", { timeout: 120_000 }, async () => {
  const dump = join(home, "dump.json");
  expect((await backup("export", "--file", dump)).code).toBe(0);

  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(req.url ?? "");
    const health: Health = { ok: true, id: BRAND.id, version: BRAND.version, role: "cortex" };
    res.setHeader("content-type", "application/json").end(JSON.stringify(health));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  writeServerFile(home, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  try {
    const refused = await backup("restore-task", dump, "1");
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("Stop it, then restore the task");
    // No route takes a dump file now (m9): the running server restores from Settings.
    expect(refused.out).toContain("Settings → Board → Data → Restore");
    expect(refused.out).not.toContain("credential");
    expect(asked).toEqual(["/api/health"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Stopped, it gets as far as the backup, which holds no such task.
  const stopped = await backup("restore-task", dump, "1");
  expect(stopped.out).toContain("Task #1 is not in this backup");
});

it("is about the first board, running or not, unless it is told another", { timeout: 120_000 }, async () => {
  // Its sign-in is this computer's, so the test's requests need no credential.
  const s = await boardsServer({ homeDir: home, dbPath: join(home, "data.sqlite"), signIn: LOCAL_SIGN_IN });
  const personal = await s.add("Personal");
  const { generalProjectId } = await s.json<BoardSnapshot>(`/b/${personal.id}/api/board`);
  await s.json(`/b/${personal.id}/api/tasks`, {
    method: "POST",
    json: { title: "Home", projectId: generalProjectId },
  });
  const [main] = await s.list();
  // A bare address is the other board's from here on.
  await s.request(`${BOARDS_PATH}/${main!.id}/archive`, { method: "POST" });
  const dump = join(home, "dump.json");
  expect((await backup("export", "--file", dump, "--board", "personal")).out).toContain("Exported 1 task(s)");
  expect((await backup("export", "--dir", join(home, "main"))).out).toContain("Exported 0 task(s)");
  const restore = (...more: string[]) => backup("restore-task", dump, "1", "--force", ...more);
  // A running Cortex takes a restored task only from a device, whichever board it is for.
  expect((await restore("--board", personal.id)).out).toContain("A server is running");

  await s.stop();
  const archived = 'The board "Main" is archived';
  expect((await restore()).out).toContain(archived);
  expect((await restore("--board", personal.id)).out).toContain("Restored task #1");
  expect((await restore("--board", "Nope")).out).toContain(
    'There is no board "Nope" here. The boards: "Main", "Personal"',
  );
  expect((await restore("--board", "Personal")).out).toContain("Restored task #1");
  // A database that isn't there isn't made by looking at it.
  rmSync(personal.folder, { recursive: true });
  expect((await backup("export", "--file", dump, "--board", "Personal")).out).toContain("isn't there");
  expect((await restore("--board", "Personal")).out).toContain("isn't there");
  expect(existsSync(personal.folder)).toBe(false);
  // Bringing the whole board back is what makes it again.
  expect((await backup("import", dump, "--board", "Personal")).out).toContain("Restored 1 task(s)");
});
