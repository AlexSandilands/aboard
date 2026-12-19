import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CLOUD_MCP_NAME, LOCAL_MCP_NAME } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";

// An agent on a machine: the same tools, on 127.0.0.1, against the runner's app, each passed on to Cortex (ADR 0042).

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function connect(h: ReturnType<typeof createTestHarness>) {
  const client = new Client({ name: "claude-code", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4318/mcp"), {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      headers.set("host", "127.0.0.1:4318");
      return Promise.resolve(h.request(url.pathname + url.search, { ...init, headers }));
    },
  });
  await client.connect(transport);
  closers.push(() => client.close());
  return client;
}

const text = (result: Awaited<ReturnType<Client["callTool"]>>): string =>
  (result as CallToolResult).content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

describe("what a runner calls itself", () => {
  it("is cortex, the name agents register it under, as Cortex's own server is", async () => {
    const agent = await connect(createTestHarness({ role: "runner" }));
    expect(agent.getServerVersion()?.name).toBe(CLOUD_MCP_NAME);
    expect(agent.getServerVersion()?.name).not.toBe(LOCAL_MCP_NAME);
  });
});

describe("the tools on a machine connected to no board", () => {
  it("refuse every call, and say how to connect it", async () => {
    const runner = createTestHarness({ role: "runner" });
    runner.services.settings.update({ machineName: "engine" });
    const agent = await connect(runner);
    for (const call of [
      { name: "get_task", arguments: { task: "#1" } },
      { name: "list_tasks", arguments: {} },
      { name: "add_to_backlog", arguments: { title: "Later", workspacePath: "/work/app" } },
    ]) {
      const result = await agent.callTool(call);
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/^UNAVAILABLE: engine isn't connected to a board yet/);
      expect(text(result)).toContain("-server connect <Cortex's address> <code>");
    }
  });
});

describe("a session on a machine linking itself", () => {
  const CODEX_A = "1c2d3e4f-2a43-4c55-9d3a-6f2c1e7d8a90";
  const CODEX_B = "2d3e4f5a-2a43-4c55-9d3a-6f2c1e7d8a91";

  /** A machine of a Cortex, whose agents' calls all go there (ADR 0042), with a task of a project set up on it. */
  async function onCortex() {
    const pair = await createBoardAndRunner({ boardRole: "cortex" });
    closers.push(pair.stop);
    const { board, machine } = pair;
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    const task = asOwner(() =>
      board.services.tasks.create({
        projectId: project.id,
        title: "Link me",
        plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
      }),
    );
    await pair.setUpFor({ id: project.id, title: project.title, remote, remoteUrl: `https://${remote}` });
    await board.integrations.fleet.check(machine.id);
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const agent = await connect(pair.runner);
    return { ...pair, task, agent };
  }
  type OnCortex = Awaited<ReturnType<typeof onCortex>>;

  /** A terminal the board opened on the machine for a Codex session that will link itself; the folder it opened in. */
  async function opened(pair: OnCortex, tmux: string, launch?: string) {
    const prepared = await pair.runner.integrations.runnerHost.interactive.session({
      taskId: pair.task.id,
      harness: "codex",
      sessionId: null,
      label: `Implementing #${pair.task.number}`,
      tmux,
      ...(launch ? { launch } : {}),
      workspace: { mode: "current" },
      actor: "user",
      carried: await pair.board.integrations.remoteWork.carried(pair.task.id, pair.machine.id),
    });
    return prepared.cwd;
  }

  const link = async (pair: OnCortex, sessionId: string, cwd: string, launch?: string) => {
    const linked = await pair.agent.callTool({
      name: "link",
      arguments: {
        task: `#${pair.task.number}`,
        agentSession: { harness: "codex", sessionId, cwd, ...(launch ? { launch } : {}) },
      },
    });
    expect(text(linked)).toContain("Linked to");
  };

  /** The terminal Cortex's link of the session records: null for none, undefined for no link. */
  const tmuxOf = (pair: OnCortex, sessionId: string) => {
    const found = pair.board.services.tasks
      .detail(pair.task.id)
      .links.find((l) => l.kind === "agent_session" && l.ref.sessionId === sessionId);
    return found?.kind === "agent_session" ? (found.ref.tmux ?? null) : undefined;
  };

  it("finds its terminal by the launch token, even with another waiting in the same folder", async () => {
    const pair = await onCortex();
    const cwd = await opened(pair, "app-aaaaaaaaaaaa", "aaaaaaaaaaaaaaaaaa");
    await opened(pair, "app-bbbbbbbbbbbb", "bbbbbbbbbbbbbbbbbb");
    await link(pair, CODEX_B, cwd, "bbbbbbbbbbbbbbbbbb");
    await link(pair, CODEX_A, cwd, "aaaaaaaaaaaaaaaaaa");
    expect(tmuxOf(pair, CODEX_B)).toBe("app-bbbbbbbbbbbb");
    expect(tmuxOf(pair, CODEX_A)).toBe("app-aaaaaaaaaaaa");
  });

  it("guesses no terminal when it passes no token, even the only one waiting in its folder", async () => {
    const pair = await onCortex();
    const cwd = await opened(pair, "app-aaaaaaaaaaaa");
    await link(pair, CODEX_A, cwd);
    expect(tmuxOf(pair, CODEX_A)).toBeNull();
  });

  it("takes no terminal for a token that isn't its own, and its own one still after ten minutes", async () => {
    const pair = await onCortex();
    const cwd = await opened(pair, "app-aaaaaaaaaaaa", "aaaaaaaaaaaaaaaaaa");
    await link(pair, CODEX_B, cwd, "cccccccccccccccccc");
    expect(tmuxOf(pair, CODEX_B)).toBeNull();
    pair.clock.now = new Date(pair.clock.now.getTime() + 11 * 60_000);
    await link(pair, CODEX_A, cwd, "aaaaaaaaaaaaaaaaaa");
    expect(tmuxOf(pair, CODEX_A)).toBe("app-aaaaaaaaaaaa");
  });

  it("forgets a terminal whose session hasn't linked itself within the hour", async () => {
    const pair = await onCortex();
    const cwd = await opened(pair, "app-aaaaaaaaaaaa", "aaaaaaaaaaaaaaaaaa");
    pair.clock.now = new Date(pair.clock.now.getTime() + 61 * 60_000);
    await link(pair, CODEX_A, cwd, "aaaaaaaaaaaaaaaaaa");
    expect(tmuxOf(pair, CODEX_A)).toBeNull();
  });
});
