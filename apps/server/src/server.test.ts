import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { startServer } from "./server.ts";
import { harnessHomesFrom } from "./services/skillSync.ts";
import { runningServerUrl } from "./serverFile.ts";
import { withoutProcesses } from "./test/harness.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function testConfig(overrides: Partial<Config> = {}): Config {
  const homeDir = mkdtempSync(join(tmpdir(), `${BRAND.id}-server-`));
  dirs.push(homeDir);
  return {
    role: "board",
    port: 0,
    webPort: 5317,
    host: "127.0.0.1",
    bind: "loopback",
    homeDir,
    dbPath: join(homeDir, "data.sqlite"),
    token: null,
    webDist: null,
    t3Home: "/nonexistent",
    pollers: false,
    userHome: "/nonexistent",
    harnessHomes: harnessHomesFrom({}, "/nonexistent"),
    sessionDirs: {
      claudeDir: "/nonexistent/.claude",
      copilotDir: "/nonexistent/.copilot",
      antigravityDir: "/nonexistent/.gemini/antigravity-cli",
      antigravityAppDir: "/nonexistent/.gemini/antigravity",
      codexHome: "/nonexistent/.codex",
    },
    worktreesDir: join(homeDir, "worktrees"),
    attachmentsDir: join(homeDir, "attachments"),
    modelPricesPath: join(homeDir, "model-prices.json"),
    ...overrides,
  };
}

// Each test boots real servers (DB + migrations), which can exceed vitest's 5s default on the Windows CI runner.
describe("startServer", { timeout: 20_000 }, () => {
  it("listens on a free port, serves health, and closes despite an open SSE stream", async () => {
    const server = await startServer(testConfig(), withoutProcesses());
    expect(server.port).toBeGreaterThan(0);
    expect(server.url).toBe(`http://127.0.0.1:${server.port}`);

    const health = await fetch(`${server.url}/api/health`);
    expect(await health.json()).toEqual({ ok: true, id: BRAND.id, version: BRAND.version, role: "board" });
    // The Origin guard must know the real port, not the 0 we asked for.
    const sameOrigin = await fetch(`${server.url}/api/health`, { headers: { origin: server.url } });
    expect(sameOrigin.status).toBe(200);

    const events = await fetch(`${server.url}/events`);
    expect(events.status).toBe(200);

    await server.close();
    await expect(fetch(`${server.url}/api/health`)).rejects.toThrow("fetch failed");
    // Idempotent: a second quit signal must not throw on the closed DB.
    await server.close();
  });

  it("sweeps the ACP run folders of dead processes at startup, and keeps a live process's", async () => {
    const acpTempDir = mkdtempSync(join(tmpdir(), `${BRAND.id}-server-acp-`));
    dirs.push(acpTempDir);
    const stale = join(acpTempDir, `${BRAND.id}-acp-999999999-aB3dE9`);
    const staleCwd = join(acpTempDir, `${BRAND.id}-acp-cwd-999999999-aB3dE9`);
    const mine = join(acpTempDir, `${BRAND.id}-acp-${process.pid}-aB3dE9`);
    const untagged = join(acpTempDir, `${BRAND.id}-acp-aB3dE9`);
    for (const dir of [stale, staleCwd, mine, untagged]) mkdirSync(dir);

    const server = await startServer(testConfig(), withoutProcesses({ acpTempDir }));
    await server.close();

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(staleCwd)).toBe(false);
    expect(existsSync(mine)).toBe(true);
    expect(existsSync(untagged)).toBe(true);
  });

  it("reports the runner role in health", async () => {
    const server = await startServer(testConfig({ role: "runner" }), withoutProcesses());
    const health = await fetch(`${server.url}/api/health`);
    expect(await health.json()).toEqual({ ok: true, id: BRAND.id, version: BRAND.version, role: "runner" });
    await server.close();
  });

  it("starts every board with a General project, once across restarts", async () => {
    const config = testConfig();
    const projectsOf = async (url: string) =>
      (await (await fetch(`${url}/api/projects`)).json()) as Array<{ id: string; title: string }>;
    const first = await startServer(config, withoutProcesses());
    const before = await projectsOf(first.url);
    expect(before.map((p) => p.title)).toEqual(["General"]);
    await first.close();

    const second = await startServer(config, withoutProcesses());
    expect(await projectsOf(second.url)).toEqual(before);
    await second.close();
  });

  it("rejects when the port is taken and releases the database", async () => {
    const first = await startServer(testConfig(), withoutProcesses());
    const config = testConfig({ port: first.port });
    await expect(startServer(config, withoutProcesses())).rejects.toMatchObject({ code: "EADDRINUSE" });
    // The failed attempt must not leave the DB file locked (Windows can't delete open files).
    rmSync(config.homeDir, { recursive: true, force: true });
    await first.close();
  });

  it("records itself in the data dir while running, so a restore can refuse", async () => {
    const config = testConfig();
    expect(await runningServerUrl(config.homeDir)).toBeNull();
    const server = await startServer(config, withoutProcesses());
    expect(await runningServerUrl(config.homeDir)).toBe(server.url);
    await server.close();
    expect(await runningServerUrl(config.homeDir)).toBeNull();
  });

  it("ignores a server file left by a server that is gone", async () => {
    const config = testConfig();
    writeFileSync(join(config.homeDir, "server.json"), JSON.stringify({ pid: 1, url: "http://127.0.0.1:1" }));
    expect(await runningServerUrl(config.homeDir)).toBeNull();
  });

  it("revalidates the web app's pages on every load and caches its hashed assets for good", async () => {
    const webDist = mkdtempSync(join(tmpdir(), `${BRAND.id}-web-`));
    dirs.push(webDist);
    writeFileSync(join(webDist, "index.html"), "<!doctype html><title>board</title>");
    writeFileSync(join(webDist, "favicon.svg"), "<svg/>");
    mkdirSync(join(webDist, "assets"));
    writeFileSync(join(webDist, "assets", "app-abc.js"), "console.log(1)");
    const server = await startServer(testConfig({ webDist }), withoutProcesses());
    const cacheControl = async (path: string) => {
      const response = await fetch(`${server.url}${path}`);
      expect(response.status).toBe(200);
      return response.headers.get("cache-control");
    };

    expect(await cacheControl("/")).toBe("no-cache");
    // A client-side route gets index.html through the SPA fallback.
    expect(await cacheControl("/settings")).toBe("no-cache");
    expect(await cacheControl("/favicon.svg")).toBe("no-cache");
    expect(await cacheControl("/assets/app-abc.js")).toBe("public, max-age=31536000, immutable");
    expect((await cacheControl("/api/health")) ?? "").not.toContain("immutable");
    await server.close();
  });
});
