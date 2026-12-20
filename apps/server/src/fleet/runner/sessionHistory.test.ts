import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Machine } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../config.ts";
import { startServer, type RunningServer } from "../../server.ts";
import { TEST_SIGN_IN, withoutProcesses } from "../../test/harness.ts";
import { serverConfig } from "../../test/serverConfig.ts";
import { claudeProjectSlug } from "../../integrations/agents/claudeSessionTitle.ts";
import { runShareSessionsCommand } from "../../cli/shareSessions.ts";
import { createConnectionFile } from "./connectionFile.ts";

// Share session history: an agent on one machine reads a session that ran on another, through Cortex, and the machine's
// owner can refuse it. Real servers on real sockets, as passThrough.test.ts has them.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const quiet = { warn: () => {}, info: () => {} };
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000, interval: 25 });
const CWD = "/work/app";

async function start(config: Partial<Config>): Promise<RunningServer> {
  const full = serverConfig(config);
  const server = await startServer(
    full,
    withoutProcesses({
      log: quiet,
      runnerHost: {
        outward: {
          fileCheckMs: 50,
          retryDelay: (failures) => (failures > 100 ? 60_000 : 100),
        },
      },
    }),
  );
  cleanups.push(async () => {
    await server.close();
    rmSync(full.homeDir, { recursive: true, force: true });
  });
  return server;
}

const machinesOf = (server: RunningServer): Machine[] => server.ctx.integrations.fleet.list().machines;

/** A runner joined to `cortex` as `name`, its Claude Code sessions kept in `claudeDir`. */
async function joined(cortex: RunningServer, name: string, claudeDir = "/nonexistent/.claude") {
  const base = serverConfig({ role: "runner" });
  const runner = await start({
    ...base,
    sessionDirs: { ...base.sessionDirs, claudeDir },
  });
  const { token } = cortex.ctx.services.devices.add({ kind: "runner", name });
  createConnectionFile((runner.ctx.config as Config).homeDir).write({
    url: cortex.url,
    token,
    board: { instanceId: cortex.ctx.instanceId, name: "board" },
  });
  const machine = await until(() => {
    const found = machinesOf(cortex).find((m) => m.name === name && m.connection === "connected");
    expect(found).toBeDefined();
    return found!;
  });
  return { runner, machine };
}

/** An agent's MCP client on the machine, calling the runner as agents there do. */
async function agentOn(runner: RunningServer) {
  const client = new Client({ name: "claude-code", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${runner.url}/mcp`)));
  cleanups.push(() => client.close());
  return async (tool: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name: tool, arguments: args });
    const first = (result.content as Array<{ type: string; text?: string }>)[0];
    return { text: first?.text ?? "", isError: result.isError === true };
  };
}

describe("a session's transcript, read through Cortex", { timeout: 30_000 }, () => {
  it("is read on the machine it ran on by an agent on another, unless that machine's owner keeps it to itself", async () => {
    const claudeDir = mkdtempSync(join(tmpdir(), "session-history-"));
    cleanups.push(() => rmSync(claudeDir, { recursive: true, force: true }));
    const sessionId = randomUUID();
    const folder = join(claudeDir, "projects", claudeProjectSlug(CWD));
    mkdirSync(folder, { recursive: true });
    const entry = {
      type: "user",
      timestamp: "2026-01-01T10:00:00.000Z",
      message: { role: "user", content: "Fix it" },
    };
    writeFileSync(join(folder, `${sessionId}.jsonl`), `${JSON.stringify(entry)}\n`);

    const cortex = await start({ role: "cortex", signIn: TEST_SIGN_IN });
    const { runner: laptop } = await joined(cortex, "laptop");
    const { runner: desk, machine } = await joined(cortex, "desk", claudeDir);
    expect(machine.shareSessions).toBe(true);

    const { services, integrations } = cortex.ctx;
    const project = services.projects.create({
      title: "App",
      repository: "github.com/acme/app",
    });
    const task = services.tasks.create({
      projectId: project.id,
      title: "Work",
    });
    services.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId,
          cwd: CWD,
          machine: { id: desk.ctx.instanceId, name: "desk" },
        },
      },
      "user",
    );

    const call = await agentOn(laptop);
    const read = await call("get_session_transcript", { task: task.id });
    expect(read.isError).toBe(false);
    expect(read.text).toContain("[user #1] Fix it");

    // Off on Cortex: refused there, before the machine is asked.
    expect(integrations.fleet.update(machine.id, { shareSessions: false }).shareSessions).toBe(false);
    const refused = await call("get_session_transcript", { task: task.id });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("desk doesn't share its session history");
    await integrations.remoteWork.syncSettings(machine.id);
    await until(() => expect(desk.ctx.services.workingCopies.sessionsShared()).toBe(false));

    // On again on Cortex but still off in the machine's own copy (one Cortex not of its owner's): the machine refuses.
    integrations.fleet.update(machine.id, { shareSessions: true });
    expect(desk.ctx.services.workingCopies.sessionsShared()).toBe(false);
    const machineRefused = await call("get_session_transcript", {
      task: task.id,
    });
    expect(machineRefused.isError).toBe(true);
    expect(machineRefused.text).toContain("desk doesn't share its session history");

    // Once it has the switch again, it serves.
    await integrations.remoteWork.syncSettings(machine.id);
    await until(() => expect(desk.ctx.services.workingCopies.sessionsShared()).toBe(true));
    expect((await call("get_session_transcript", { task: task.id })).text).toContain("[user #1] Fix it");
  });

  it("is kept on the machine while its owner's own switch there is off, whatever the board's says", async () => {
    const claudeDir = mkdtempSync(join(tmpdir(), "session-history-"));
    cleanups.push(() => rmSync(claudeDir, { recursive: true, force: true }));
    const sessionId = randomUUID();
    const folder = join(claudeDir, "projects", claudeProjectSlug(CWD));
    mkdirSync(folder, { recursive: true });
    const entry = {
      type: "user",
      timestamp: "2026-01-01T10:00:00.000Z",
      message: { role: "user", content: "Fix it" },
    };
    writeFileSync(join(folder, `${sessionId}.jsonl`), `${JSON.stringify(entry)}\n`);

    const cortex = await start({ role: "cortex", signIn: TEST_SIGN_IN });
    const { runner: laptop } = await joined(cortex, "laptop");
    const { runner: desk, machine } = await joined(cortex, "desk", claudeDir);
    const { services, integrations } = cortex.ctx;
    expect((await integrations.fleet.check(machine.id)).machineSharesSessions).toBe(true);

    const project = services.projects.create({
      title: "App",
      repository: "github.com/acme/app",
    });
    const task = services.tasks.create({
      projectId: project.id,
      title: "Work",
    });
    services.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId,
          cwd: CWD,
          machine: { id: desk.ctx.instanceId, name: "desk" },
        },
      },
      "user",
    );
    const call = await agentOn(laptop);
    const read = () => call("get_session_transcript", { task: task.id });
    expect((await read()).text).toContain("[user #1] Fix it");

    // Its owner, on the machine, switches its own off: the machine refuses at once, before the board has heard.
    const owner = (args: string[]) =>
      runShareSessionsCommand(args, {
        config: desk.ctx.config as Config,
        out: () => {},
      });
    expect(owner(["off"])).toBe(0);
    const ownerOff =
      "desk doesn't share its session history: its owner switched Share session history off on the machine itself";
    const refused = await read();
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(ownerOff);

    // Whoever runs Cortex can't switch it back on: the board's switch, and its copy on the machine, are only the board's.
    integrations.fleet.update(machine.id, { shareSessions: false });
    await integrations.remoteWork.syncSettings(machine.id);
    await until(() => expect(desk.ctx.services.workingCopies.sessionsShared()).toBe(false));
    expect(integrations.fleet.update(machine.id, { shareSessions: true }).shareSessions).toBe(true);
    await integrations.remoteWork.syncSettings(machine.id);
    await until(() => expect(desk.ctx.services.workingCopies.sessionsShared()).toBe(true));
    expect((await read()).text).toContain(ownerOff);

    // Once its status says so, Cortex shows it and refuses without asking: even with the owner's switch on again on the
    // machine, which would serve, the board goes by the status it last read until it reads the next.
    expect((await integrations.fleet.check(machine.id)).machineSharesSessions).toBe(false);
    expect(owner(["on"])).toBe(0);
    expect((await read()).text).toContain(ownerOff);

    // With the next status it reads again, with no restart of either.
    expect((await integrations.fleet.check(machine.id)).machineSharesSessions).toBe(true);
    expect((await read()).text).toContain("[user #1] Fix it");
  });
});
