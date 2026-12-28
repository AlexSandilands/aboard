import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { DataFolderInUseError, dataFolderInUse, refuseNewerData, takeDataFolder } from "./dataFolder.ts";
import { startServer } from "./server.ts";
import { withoutProcesses } from "./test/harness.ts";
import { serverConfig } from "./test/serverConfig.ts";
import { PROCESS_TEST_TIMEOUT } from "./test/timeouts.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-data-folder-`));
  dirs.push(dir);
  return dir;
};

describe("a data folder", () => {
  it("isn't for an app older than the service that used it last", async () => {
    const homeDir = folder();
    const config = serverConfig({ homeDir, role: "runner" });
    // One nobody has used yet, then one this very version has.
    refuseNewerData(config);
    await (await startServer(config, withoutProcesses())).close();
    refuseNewerData(config);
    const newer = new DatabaseSync(config.dbPath);
    newer.prepare("INSERT INTO migrations (name, applied_at) VALUES (?, ?)").run("9999_newer.sql", "2099-01-01");
    newer.close();
    expect(() => refuseNewerData(config)).toThrow("last used by a newer version");
  });

  it("is one server's at a time, and free again once it lets go", () => {
    const home = folder();
    expect(dataFolderInUse(home)).toBe(false);
    const letGo = takeDataFolder(home);
    expect(() => takeDataFolder(home)).toThrow(DataFolderInUseError);
    expect(dataFolderInUse(home)).toBe(true);
    // Asking doesn't take it from the one that has it.
    expect(dataFolderInUse(home)).toBe(true);
    letGo();
    letGo();
    expect(dataFolderInUse(home)).toBe(false);
    takeDataFolder(home)();
  });

  it("is another process's until that ends, however it ends", { timeout: PROCESS_TEST_TIMEOUT }, async () => {
    const home = folder();
    const lock = JSON.stringify(join(home, "in-use.lock"));
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         globalThis.lock = new DatabaseSync(${lock});
         globalThis.lock.exec("BEGIN EXCLUSIVE");
         console.log("taken");
         setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    await once(child.stdout, "data");
    expect(dataFolderInUse(home)).toBe(true);
    const ended = once(child, "exit");
    child.kill("SIGKILL");
    await ended;
    expect(dataFolderInUse(home)).toBe(false);
  });

  it("is a server's from before it opens its databases until it has closed them", async () => {
    const config = serverConfig({ role: "runner" });
    dirs.push(config.homeDir);
    const letGo = takeDataFolder(config.homeDir);
    await expect(startServer(config, withoutProcesses())).rejects.toThrow("another server is using");
    expect(existsSync(config.dbPath)).toBe(false);
    letGo();
    const server = await startServer(config, withoutProcesses());
    expect(dataFolderInUse(config.homeDir)).toBe(true);
    await expect(startServer(config, withoutProcesses())).rejects.toThrow("another server is using");
    await server.close();
    expect(dataFolderInUse(config.homeDir)).toBe(false);
  });

  it("is free again after a server that couldn't start", async () => {
    const config = serverConfig({ role: "runner" });
    dirs.push(config.homeDir);
    const other = await startServer(serverConfig({ role: "runner" }), withoutProcesses());
    dirs.push(other.homeDir);
    await expect(startServer({ ...config, port: other.port }, withoutProcesses())).rejects.toThrow("EADDRINUSE");
    expect(dataFolderInUse(config.homeDir)).toBe(false);
    await other.close();
  });
});
