import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND, brandEnv, type Health } from "@repo/contracts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeServerFile } from "./serverFile.ts";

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
    expect(asked).toEqual(["/api/health"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Stopped, it gets as far as the backup, which holds no such task.
  const stopped = await backup("restore-task", dump, "1");
  expect(stopped.out).toContain("Task #1 is not in this backup");
});
