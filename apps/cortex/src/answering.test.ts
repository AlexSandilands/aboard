import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, brandEnv, Health, UpdatingHealth } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAnswering, type Answering } from "./answering.ts";
import { updateAnswers } from "./hosting.ts";
import { createTrials } from "./trials.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freePort(): Promise<number> {
  const server = createTcpServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function answeringOn(port: number, warn: (why: string) => void = () => {}): Answering {
  const answers = updateAnswers({ [brandEnv("PORT")]: String(port) });
  const answering = createAnswering(new URL("./answer.ts", import.meta.url), answers, warn);
  cleanups.push(() => answering.stop());
  return answering;
}

const ask = (port: number, path = "/api/health", init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, { ...init, signal: AbortSignal.timeout(1_000) });

/**
 * A new version as the entry point sees it: busy for `slowMs`, in which it can't answer, then it says that it wants the port and
 * listens as the server does. It works, unless `hangs`: then it only keeps the port, or doesn't get that far.
 */
const VERSION = `
  const { rmSync, writeFileSync } = require("node:fs");
  const [trial, wanted, port, slowMs, hangs] = process.argv.slice(1);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(slowMs));
  writeFileSync(wanted, "");
  const server = require("node:http").createServer((_, res) => res.end("the new version"));
  const listen = () => server.listen(Number(port), "127.0.0.1");
  server.on("error", () => setTimeout(listen, 20));
  server.on("listening", () => {
    if (hangs === "yes") return Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    rmSync(trial);
  });
  listen();
  process.on("SIGTERM", () => process.exit(0));`;

/** An update on trial, with the entry point's answer on its port. */
async function onTrial({
  slowMs,
  hangs = false,
  limitMs = 20_000,
}: {
  slowMs: number;
  hangs?: boolean;
  limitMs?: number;
}) {
  const dir = mkdtempSync(join(tmpdir(), "answering-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const [trial, wanted] = [join(dir, "trial"), join(dir, "wants-port")];
  writeFileSync(trial, "");
  const port = await freePort();
  const answering = answeringOn(port);
  const signals = new EventEmitter();
  const didntStart = vi.fn<(why: string) => void>();
  const trials = createTrials({
    countStart: () => {
      rmSync(wanted, { force: true });
      return true;
    },
    onTrial: () => existsSync(trial),
    didntStart,
    dataInUse: () => false,
    portWanted: () => existsSync(wanted),
    answering,
    limitMs,
    betweenMs: 0,
    signals,
  });
  await answering.start();
  const run = () =>
    trials.run({
      file: process.execPath,
      args: ["-e", VERSION, trial, wanted, String(port), String(slowMs), hangs ? "yes" : "no"],
      env: process.env,
    });
  return { run, port, signals, didntStart, works: () => !existsSync(trial) };
}

/** A host that stops the container after three health checks in a row without an answer, as Railway does, only sooner. */
function host(port: number, signals: EventEmitter) {
  let missed = 0;
  let checks = 0;
  const seen = { stopped: false, checks: () => checks };
  const check = async () => {
    checks += 1;
    const answered = await ask(port).then(
      (res) => res.ok,
      () => false,
    );
    missed = answered ? 0 : missed + 1;
    if (missed < 3 || seen.stopped) return;
    seen.stopped = true;
    signals.emit("SIGTERM");
  };
  const timer = setInterval(() => void check(), 150);
  cleanups.push(() => clearInterval(timer));
  return seen;
}

// Not on Windows, as the image is always Linux.
describe.skipIf(process.platform === "win32")("the health check during an update", { timeout: 20_000 }, () => {
  it("is answered for as long as a slow new version takes, which then has the port", async () => {
    const { run, port, signals, works } = await onTrial({ slowMs: 1_500 });
    const asked = host(port, signals);
    const ended = run();
    await vi.waitFor(() => expect(works() || asked.stopped).toBe(true), { timeout: 15_000 });
    expect(asked.stopped).toBe(false);
    expect(asked.checks()).toBeGreaterThan(5);
    expect(await (await ask(port)).text()).toBe("the new version");
    signals.emit("SIGTERM");
    expect(await ended).toBe(0);
  });

  it("has a version that hangs ended after its time, and is answered again for the next try", async () => {
    // One that hangs before it wants the port, and one that hangs once it has it.
    for (const slowMs of [60_000, 0]) {
      const { run, port, didntStart } = await onTrial({ slowMs, hangs: true, limitMs: 1_000 });
      expect(await run()).toBe("again");
      expect(didntStart).toHaveBeenCalledOnce();
      await vi.waitFor(async () => expect((await ask(port)).status).toBe(200), { timeout: 5_000 });
      // The next try gets the port too.
      expect(await run()).toBe("again");
      expect(didntStart).toHaveBeenCalledTimes(2);
    }
  });
});

describe.skipIf(process.platform === "win32")("what is answered during an update", () => {
  it("is healthy for the host, and no server for anything that looks for one", async () => {
    const port = await freePort();
    await answeringOn(port).start();
    const health = await ask(port, "/api/health?from=host");
    expect(health.status).toBe(200);
    const body: unknown = await health.json();
    expect(Health.safeParse(body).success).toBe(false);
    expect(UpdatingHealth.parse(body).id).toBe(BRAND.id);
    expect((await ask(port, "/api/health", { method: "HEAD" })).status).toBe(200);

    for (const [path, method] of [
      ["/", "GET"],
      ["/api/tasks", "GET"],
      ["/mcp", "POST"],
      ["/api/health", "POST"],
    ] as const) {
      const away = await ask(port, path, { method });
      expect([away.status, away.headers.get("retry-after")]).toEqual([503, "5"]);
      expect(await away.json()).toMatchObject({ error: { code: "UNAVAILABLE" } });
    }
  });

  it("waits for a port that is still in use, and lets go of it at once", async () => {
    const port = await freePort();
    const before = createServer((_, res) => res.end("before")).listen(port, "127.0.0.1");
    await new Promise((resolve) => before.once("listening", resolve));
    const answering = answeringOn(port);
    const started = answering.start();
    before.close();
    before.closeAllConnections();
    await started;
    expect((await ask(port)).status).toBe(200);
    await answering.stop();
    await expect(ask(port)).rejects.toThrow("fetch failed");
  });

  it("goes on without an answer, and says so, when the port can't be had", async () => {
    const warn = vi.fn<(why: string) => void>();
    const answering = answeringOn(99_999, warn);
    await answering.start();
    expect(warn).toHaveBeenCalledOnce();
    await answering.stop();
  });
});
