import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskLinksReply, type Machine } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../config.ts";
import { startServer, type RunningServer } from "../../server.ts";
import { TEST_SIGN_IN, withoutProcesses } from "../../test/harness.ts";
import { serverConfig } from "../../test/serverConfig.ts";
import { asOwner } from "../../test/signIn.ts";
import { createCarriedLinker } from "./carriedLinks.ts";
import { createConnectionFile } from "./connectionFile.ts";

const quiet = { warn: () => {}, info: () => {} };
const SESSION = "0a54048e-6927-4cf7-b070-aea7cd3801cc";

// A runner of a Cortex and the Cortex, on real sockets: what the machine sends is what Cortex links.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000, interval: 25 });

async function start(config: Partial<Config>): Promise<RunningServer> {
  const full = serverConfig(config);
  const server = await startServer(
    full,
    withoutProcesses({
      log: quiet,
      runnerHost: { outward: { fileCheckMs: 50, retryDelay: (failures) => (failures > 100 ? 60_000 : 100) } },
    }),
  );
  cleanups.push(async () => {
    await server.close();
    rmSync(full.homeDir, { recursive: true, force: true });
  });
  return server;
}

async function joined() {
  const cortex = await start({ role: "cortex", signIn: TEST_SIGN_IN });
  const runner = await start({ role: "runner" });
  const { token } = cortex.ctx.services.devices.add({ kind: "runner", name: "engine" });
  createConnectionFile((runner.ctx.config as Config).homeDir).write({
    url: cortex.url,
    token,
    board: { instanceId: cortex.ctx.instanceId, name: "board" },
  });
  await until(() => {
    const machines: Machine[] = cortex.ctx.integrations.fleet.list().machines;
    expect(machines.find((m) => m.name === "engine" && m.connection === "connected")).toBeDefined();
    expect(runner.ctx.runner?.cortex()).toBeTruthy();
  });
  return { cortex, runner };
}

describe("a session whose answer to Cortex was lost", () => {
  it("still ends linked on Cortex, as this machine's, once; and the machine reads the task's links from Cortex", async () => {
    const { cortex, runner } = await joined();
    const { services } = cortex.ctx;
    const project = services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const task = asOwner(() => services.tasks.create({ projectId: project.id, title: "Carried", plan: undefined }));
    const folder = mkdtempSync(join(tmpdir(), "carried-"));
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
    const { bridge } = runner.ctx.integrations.runnerHost;
    const linker = createCarriedLinker({ bridge, connected: () => true, log: quiet });
    // Cortex never had the answer that carried it: only the machine's own call links it.
    const session = { harness: "claude-code" as const, sessionId: SESSION, cwd: folder, tmux: "aboard-1" };
    await linker.link(task.id, { agentSession: session, label: "Implementing" }, "user");
    // The answer did arrive after all: linked once still.
    await linker.link(task.id, { agentSession: session, label: "Implementing" }, "user");
    const links = services.tasks.detail(task.id).links.filter((l) => l.kind === "agent_session");
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      label: "Implementing",
      ref: { sessionId: SESSION, tmux: "aboard-1", machine: { id: runner.ctx.instanceId, name: "engine" } },
    });

    // A thread that plans several tasks is linked as one, which only the machine says.
    const t3Thread = { environmentId: "env-engine", threadId: "9a54048e-6927-4cf7-b070-aea7cd3801cc" };
    await linker.link(task.id, { t3Thread, label: "Planning #1, #2", planning: true }, "user");
    await linker.link(task.id, { t3Thread }, "claude-code");
    const thread = services.tasks.detail(task.id).links.filter((l) => l.kind === "t3_thread");
    expect(thread).toMatchObject([{ label: "Planning #1, #2", planning: true }]);
    services.links.remove(thread[0]!.id, "user");

    const read = TaskLinksReply.parse(await bridge.request("taskLinks", { taskId: task.id }));
    expect(read.links.map((l) => l.id)).toEqual([links[0]!.id]);
  });
});
