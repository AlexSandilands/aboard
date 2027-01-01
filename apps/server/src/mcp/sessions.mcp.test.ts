import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";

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
});
