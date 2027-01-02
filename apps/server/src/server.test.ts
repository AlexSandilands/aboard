import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { BOARD_REVISION_HEADER, BRAND, FLEET_CONNECT_PATH, SIGN_IN_PAGE_PATH, type BoardList } from "@repo/contracts";
import { afterEach, describe, expect, inject, it } from "vitest";
import type { Config } from "./config.ts";
import { serveSocketPath } from "./integrations/signIn/serveSocket.ts";
import { startServer } from "./server.ts";
import { runningServerUrl } from "./serverFile.ts";
import { withoutProcesses } from "./test/harness.ts";
import { localCortexConfig, serverConfig } from "./test/serverConfig.ts";
import { ownFetch } from "./test/ownFetch.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function testConfig(overrides: Partial<Config> = {}): Config {
  const config = serverConfig(overrides);
  dirs.push(config.homeDir);
  return config;
}

/** A Cortex for this computer, which lets in a request from it with no credential, without its runner. */
function localConfig(overrides: Partial<Config> = {}): Config {
  const config = localCortexConfig(overrides, { runner: false });
  dirs.push(config.homeDir);
  return config;
}

// Each test boots real servers (DB + migrations), which can exceed vitest's 5s default on the Windows CI runner.
describe("startServer", { timeout: 20_000 }, () => {
  it("listens on a free port, serves health, and closes despite an open SSE stream", async () => {
    const server = await startServer(localConfig(), withoutProcesses());
    expect(server.port).toBeGreaterThan(0);
    expect(server.url).toBe(`http://127.0.0.1:${server.port}`);

    const health = await ownFetch(`${server.url}/api/health`);
    expect(await health.json()).toEqual({ ok: true, id: BRAND.id, version: BRAND.version, role: "cortex" });
    // The Origin guard must know the real port, not the 0 we asked for.
    const sameOrigin = await ownFetch(`${server.url}/api/health`, { headers: { origin: server.url } });
    expect(sameOrigin.status).toBe(200);

    const events = await ownFetch(`${server.url}/events`);
    expect(events.status).toBe(200);

    await server.close();
    await expect(ownFetch(`${server.url}/api/health`)).rejects.toThrow("ECONNREFUSED");
    // Idempotent: a second quit signal must not throw on the closed DB.
    await server.close();
  });

  it("waits for a port that comes free in a moment, as the image's entry point answers on it until then", async () => {
    const entryPoint = createServer();
    await new Promise<void>((resolve) => entryPoint.listen(0, "127.0.0.1", resolve));
    const { port } = entryPoint.address() as AddressInfo;
    const server = await startServer(localConfig({ port }), withoutProcesses(), {
      runner: () => null,
      portComesFree: () => {
        setTimeout(() => entryPoint.close(), 200);
        return true;
      },
    });
    expect((await ownFetch(`${server.url}/api/health`)).status).toBe(200);
    await server.close();
  });

  // A runner's: Cortex runs no agents of its own.
  it("sweeps the ACP run folders of dead processes at startup on a runner, and keeps a live process's", async () => {
    const acpTempDir = mkdtempSync(join(tmpdir(), `${BRAND.id}-server-acp-`));
    dirs.push(acpTempDir);
    const stale = join(acpTempDir, `${BRAND.id}-acp-999999999-aB3dE9`);
    const staleCwd = join(acpTempDir, `${BRAND.id}-acp-cwd-999999999-aB3dE9`);
    const mine = join(acpTempDir, `${BRAND.id}-acp-${process.pid}-aB3dE9`);
    const untagged = join(acpTempDir, `${BRAND.id}-acp-aB3dE9`);
    for (const dir of [stale, staleCwd, mine, untagged]) mkdirSync(dir);

    const cortex = await startServer(testConfig(), withoutProcesses({ acpTempDir }));
    await cortex.close();
    expect(existsSync(stale)).toBe(true);

    const server = await startServer(testConfig({ role: "runner" }), withoutProcesses({ acpTempDir }));
    await server.close();

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(staleCwd)).toBe(false);
    expect(existsSync(mine)).toBe(true);
    expect(existsSync(untagged)).toBe(true);
  });

  it("closes a runner only once the operations it was running have ended", async () => {
    const server = await startServer(testConfig({ role: "runner" }), withoutProcesses());
    let ended = false;
    server.ctx.integrations.runnerHost.jobs.start(
      { id: "op", kind: "operation" },
      async (_request, _update, signal) => {
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        await new Promise((resolve) => setTimeout(resolve, 50));
        ended = true;
      },
      { cancellable: true },
    );
    await Promise.resolve();
    await server.close();
    expect(ended).toBe(true);
  });

  // Tailscale sign-in (docs/features/cortex.md#tailscale): `tailscale serve` reaches the server on a socket only the
  // server's user opens, and the login it names is believed there alone. Serve's Unix sockets aren't on Windows.
  it.skipIf(process.platform === "win32")(
    "with Tailscale sign-in, believes serve's login on its socket alone (M2)",
    async () => {
      const origin = "https://engine.tail1234.ts.net";
      const config = testConfig({
        // A short folder straight under the run's (`test/tempRoot.ts`), not the worker's: the socket's whole path must
        // fit in about a hundred bytes, whatever the worker's number (`w10` is a byte longer than `w9`).
        homeDir: mkdtempSync(join(inject("tempRoot"), "s")),
        proxy: "tailscale",
        signIn: { provider: { kind: "tailscale" }, ownerEmail: "alex@github", origin, cookieSecret: "x".repeat(32) },
      });
      const server = await startServer(config, withoutProcesses());
      try {
        const socketPath = serveSocketPath(config.homeDir);
        expect(statSync(socketPath).mode & 0o777).toBe(0o600);
        expect(statSync(dirname(socketPath)).mode & 0o777).toBe(0o700);
        // As `tailscale serve` sends it to a Unix socket: Host is `localhost`, and the address the browser asked for is
        // in X-Forwarded-Host (ipn/ipnlocal/serve.go, reverseProxy's Rewrite and addProxyForwardedHeaders).
        const serve = {
          host: "localhost",
          "x-forwarded-for": "100.101.102.103",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "engine.tail1234.ts.net",
          "tailscale-user-login": "alex@github",
        };
        const page = (over: { socketPath: string } | { port: number }, headers: Record<string, string> = serve) =>
          new Promise<{ status: number; body: string }>((resolve, reject) => {
            const req = httpRequest({ ...over, host: "127.0.0.1", path: SIGN_IN_PAGE_PATH, headers }, (res) => {
              let body = "";
              res.on("data", (chunk: Buffer) => (body += chunk.toString()));
              res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
            });
            req.on("error", reject);
            req.end();
          });
        const served = await page({ socketPath });
        expect(served.status).toBe(200);
        expect(served.body).toContain("Sign in as alex@github");
        // serve always names the address asked for: without it, or with another, it isn't serve's request for this one.
        const { "x-forwarded-host": _named, ...unnamed } = serve;
        expect((await page({ socketPath }, unnamed)).status).toBe(403);
        expect((await page({ socketPath }, { ...serve, "x-forwarded-host": "other.tail1234.ts.net" })).status).toBe(
          403,
        );
        // The same headers from a program on this computer, over loopback: nobody, with serve's Host or the public one.
        expect((await page({ port: server.port })).status).toBe(403);
        expect((await page({ port: server.port }, { ...serve, host: "engine.tail1234.ts.net" })).status).toBe(403);

        // A machine connects through serve too: its connection opens on the socket.
        const { token } = server.ctx.services.devices.add({ kind: "runner", name: "engine" });
        const opened = await new Promise<number>((resolve, reject) => {
          const req = httpRequest({
            socketPath,
            path: FLEET_CONNECT_PATH,
            headers: {
              ...serve,
              authorization: `Bearer ${token}`,
              connection: "Upgrade",
              upgrade: "websocket",
              "sec-websocket-version": "13",
              "sec-websocket-key": randomBytes(16).toString("base64"),
            },
          });
          req.on("upgrade", (res, socket) => {
            socket.destroy();
            resolve(res.statusCode ?? 0);
          });
          req.on("response", (res) => resolve(res.statusCode ?? 0));
          req.on("error", reject);
          req.end();
        });
        expect(opened).toBe(101);
      } finally {
        await server.close();
      }
      expect(existsSync(serveSocketPath(config.homeDir))).toBe(false);
    },
  );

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
    // Nor does a file left by one that is gone keep a restore away.
    writeFileSync(join(config.homeDir, "server.json"), JSON.stringify({ pid: 1, url: "http://127.0.0.1:1" }));
    expect(await runningServerUrl(config.homeDir)).toBeNull();
  });

  describe("sending less", () => {
    const script = "console.log(1);".repeat(200);

    /** A server with a built web app, whose script has compressed copies beside it as the build makes them. */
    async function withWebApp() {
      const webDist = mkdtempSync(join(tmpdir(), `${BRAND.id}-web-`));
      dirs.push(webDist);
      writeFileSync(join(webDist, "index.html"), '<!doctype html><meta name="board" content="" /><title>board</title>');
      mkdirSync(join(webDist, "assets"));
      const path = join(webDist, "assets", "app-abc.js");
      writeFileSync(path, script);
      writeFileSync(`${path}.br`, brotliCompressSync(script));
      writeFileSync(`${path}.gz`, gzipSync(script));
      return startServer(localConfig({ webDist }), withoutProcesses());
    }
    /** What goes over the wire: `fetch` would undo the encoding, but its headers say which it was. */
    const get = (url: string, encoding: string) => fetch(url, { headers: { "accept-encoding": encoding } });

    it("streams events uncompressed and at once, from the revision the board was read at", async () => {
      const server = await withWebApp();
      const board = await get(`${server.url}/api/board`, "gzip");
      const revision = board.headers.get(BOARD_REVISION_HEADER);
      expect(board.headers.get("server-timing")).toMatch(/^read;dur=[\d.]+, json;dur=[\d.]+$/);
      const events = await get(`${server.url}/events`, "gzip, br");
      expect(events.headers.get("content-encoding")).toBeNull();
      const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
      const next = async () => (await reader.read()).value;
      expect(await next()).toContain(`event: ready\ndata: ${JSON.stringify({ revision })}`);
      const [project] = (await (await fetch(`${server.url}/api/projects`)).json()) as Array<{ id: string }>;
      await fetch(`${server.url}/api/projects/${project!.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", origin: server.url },
        body: JSON.stringify({ title: "Renamed" }),
      });
      expect(await next()).toContain("project.upserted");
      // A page that read the board before that change can tell.
      const after = (await get(`${server.url}/api/board`, "gzip")).headers.get(BOARD_REVISION_HEADER);
      expect(after).not.toBe(revision);
      await reader.cancel();
      await server.close();
    });

    it("writes the board of its address in every page, by its name or id, and none for an address of none", async () => {
      const server = await withWebApp();
      const boardOf = async (path: string) =>
        /name="board" content="([^"]*)"/.exec(await (await fetch(`${server.url}${path}`)).text())?.[1];
      const list = async () => (await (await fetch(`${server.url}/api/boards`)).json()) as BoardList;
      const first = (await list()).current;
      const made = await fetch(`${server.url}/api/boards`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: server.url },
        body: JSON.stringify({ name: "My Work", color: 25 }),
      });
      const { id: second } = (await made.json()) as { id: string };
      for (const path of ["/", "/index.html", "/settings/providers", "/?task=1"])
        expect(await boardOf(path)).toBe(first);
      for (const path of [`/b/${second}/?task=1`, `/b/${second}/settings`, "/b/my-work/settings"])
        expect(await boardOf(path)).toBe(second);
      // No board to ask for: the page finds out what is wrong from the list.
      expect(await boardOf("/b/zzzzzzzz/")).toBe("");
      await server.close();
    });
  });
});
