import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";
import { harnessOfClient } from "./format.ts";

const ID = "b76a4a91-3196-48df-a421-9a32d5ac9978";

type Harness = ReturnType<typeof createTestHarness>;

/** An SDK client that says it is `userAgent`; the stateless server reads the caller from it on tool calls. */
async function connect(h: Harness, userAgent: string, port = 4317) {
  const client = new Client({ name: "test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      headers.set("host", `127.0.0.1:${port}`);
      headers.set("user-agent", userAgent);
      return Promise.resolve(h.request(url.pathname + url.search, { ...init, headers }));
    },
  });
  await client.connect(transport);
  return client;
}

const text = (result: unknown) =>
  (result as CallToolResult).content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

describe("agent sessions over MCP", () => {
  const open: Array<{ client: Client; h: Harness }> = [];
  afterEach(async () => {
    for (const { client } of open.splice(0)) await client.close();
  });

  async function setup(userAgent = "claude-code/2.1.301") {
    const h = createTestHarness();
    const client = await connect(h, userAgent);
    open.push({ client, h });
    const project = h.services.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    const task = h.services.tasks.create({
      projectId: project.id,
      title: "Work",
      plan: { phases: [{ title: "P", steps: [{ title: "s" }] }] },
    });
    return { h, client, task };
  }

  it("links the caller's own session, on the machine it runs on", async () => {
    // A session runs on a machine, whose runner passes the call on to Cortex (ADR 0042).
    const pair = await createBoardAndRunner();
    const { board, runner, machine } = pair;
    const remote = "github.com/acme/alpha";
    const project = board.services.projects.create({ title: "Alpha", repository: remote });
    const task = asOwner(() =>
      board.services.tasks.create({
        projectId: project.id,
        title: "Work",
        plan: { phases: [{ title: "P", steps: [{ title: "s" }] }] },
      }),
    );
    await pair.setUpFor({ id: project.id, title: project.title, remote, remoteUrl: `https://${remote}` });
    await board.integrations.fleet.check(machine.id);
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const client = await connect(runner, "claude-code/2.1.301", 4318);
    try {
      const result = await client.callTool({
        name: "link",
        arguments: {
          task: `#${task.number}`,
          agentSession: { harness: "claude-code", sessionId: ID, cwd: "/work/alpha" },
        },
      });
      expect(text(result)).toContain(`Claude Code session ${ID}`);
      expect(board.services.tasks.summary(task.id).links).toMatchObject([
        { kind: "agent_session", ref: { harness: "claude-code", sessionId: ID, cwd: "/work/alpha" } },
      ]);
    } finally {
      await client.close();
      pair.stop();
    }
  });

  it("refuses a made-up session id, and more than one kind of link per call", async () => {
    const { client, task } = await setup();
    const bad = await client.callTool({
      name: "link",
      arguments: {
        task: `#${task.number}`,
        agentSession: { harness: "claude-code", sessionId: "my-session", cwd: "/w" },
      },
    });
    expect((bad as CallToolResult).isError).toBe(true);
    expect(text(bad)).toMatch(/sessionId must be a UUID/);
    const both = await client.callTool({
      name: "link",
      arguments: {
        task: `#${task.number}`,
        value: "https://example.com",
        agentSession: { harness: "claude-code", sessionId: ID, cwd: "/w" },
      },
    });
    expect(text(both)).toMatch(/exactly one of value, t3Thread or agentSession/);
  });

  it("never repeats a refused value that isn't shaped like an id", async () => {
    const { client, task } = await setup();
    const secret = "API_KEY=abc123 PATH=/usr/bin";
    const bad = [
      { value: secret },
      { agentSession: { harness: "claude-code", sessionId: secret, cwd: "/w" } },
      { agentSession: { harness: "claude-code", sessionId: ID, cwd: secret } },
      { agentSession: { harness: secret, sessionId: ID, cwd: "/w" } },
    ];
    for (const args of bad) {
      const result = await client.callTool({ name: "link", arguments: { task: `#${task.number}`, ...args } });
      expect((result as CallToolResult).isError).toBe(true);
      expect(text(result)).not.toContain("abc123");
    }
  });

  it.each([
    ["claude-code", "claude-code"],
    ["Claude Code", "claude-code"],
    // The board doesn't offer the Copilot CLI (ADR 0022), so its client is answered like an unknown one.
    ["github-copilot-cli", null],
    ["codex-mcp-client", "codex"],
    ["antigravity-client", "antigravity"],
    ["Codex", null],
    ["Visual Studio Code", null],
    [undefined, null],
  ])("reads client %j as %j", (client, harness) => expect(harnessOfClient(client)).toBe(harness));
});
