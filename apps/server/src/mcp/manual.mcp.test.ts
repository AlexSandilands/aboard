import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { startPlanned } from "../sail/automations/startPlanned.ts";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";

type Harness = ReturnType<typeof createTestHarness>;

async function connect(h: Harness) {
  const client = new Client({ name: "claude-code", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"), {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      headers.set("host", "127.0.0.1:4317");
      return Promise.resolve(h.request(url.pathname + url.search, { ...init, headers }));
    },
  });
  await client.connect(transport);
  return client;
}

const repository = "github.com/acme/proj";

describe("manual tasks over MCP", () => {
  let h: Harness;
  let agent: Client;

  const raw = async (name: string, args: Record<string, unknown>) => {
    const result = (await agent.callTool({ name, arguments: args })) as CallToolResult;
    return { text: result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"), error: !!result.isError };
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const { text, error } = await raw(name, args);
    expect(error ? text : null).toBeNull();
    return text;
  };

  beforeEach(async () => {
    h = createTestHarness({ integrations: { automations: [startPlanned] } });
    agent = await connect(h);
  });
  afterEach(async () => {
    await agent.close();
    h.db.close();
  });

  it("is for a person: no agent is started on it, linked to it or asked to review it, and Sail leaves it", async () => {
    const t3Thread = { environmentId: "env", threadId: "thread-9" };
    const person = { repository, manual: true, t3Thread };
    await call("add_to_backlog", { ...person, title: "Ask for access" });
    // No plan needed to be Planned, as it is no agent's to follow.
    expect(await call("create_task", { ...person, title: "Sign off" })).toMatch(/\[Planned\][^]*Manual task: yes/);
    for (const [tool, args] of [
      ["get_handoff_prompt", {}],
      ["start_task_thread", {}],
      ["start_review", {}],
      ["link", { value: "t3code://threads/env/thread-1" }],
      ["update_task", { sail: "on" }],
    ] as const) {
      for (const task of ["#1", "#2"]) {
        const { text, error } = await raw(tool, { task, ...args });
        expect({ tool, text, error }).toEqual({ tool, text: expect.stringContaining("manual task"), error: true });
      }
    }
    expect(await raw("add_to_backlog", { ...person, title: "M", sail: "on" })).toMatchObject({
      error: true,
      text: expect.stringContaining("manual task"),
    });
    // The thread that made them isn't linked either.
    expect(h.services.tasks.summaries().map((t) => [t.manual, t.sail, t.links])).toEqual([
      [true, null, []],
      [true, null, []],
    ]);

    // An agent's task is made a person's, and back.
    await call("add_to_backlog", { title: "Code", repository });
    expect(await call("update_task", { task: "#3", manual: true })).toContain("Manual task: yes");
    expect(await call("update_task", { task: "#3", manual: false })).not.toContain("Manual task");
  });
});

describe("a manual task, to an agent on a machine", () => {
  it("refuses a session linking itself to it", async () => {
    const pair = await createBoardAndRunner({ boardRole: "cortex" });
    const project = pair.board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const task = asOwner(() => pair.board.services.tasks.create({ projectId: project.id, title: "Ask", manual: true }));
    // An agent on the machine: the runner passes its call on to Cortex, saying which machine the session is on.
    const agent = await connect(pair.runner);
    try {
      const result = (await agent.callTool({
        name: "link",
        arguments: {
          task: `#${task.number}`,
          agentSession: { harness: "claude-code", sessionId: crypto.randomUUID(), cwd: "/work/app" },
        },
      })) as CallToolResult;
      expect(result.isError).toBe(true);
      expect(result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n")).toContain("manual task");
      expect(pair.board.services.tasks.summary(task.id).links).toEqual([]);
    } finally {
      await agent.close();
      pair.stop();
    }
  });
});
