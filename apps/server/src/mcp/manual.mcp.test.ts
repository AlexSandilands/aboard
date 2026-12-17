import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { SAIL_START_PLANNED, startPlanned } from "../sail/automations/startPlanned.ts";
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

  it("creates one with add_to_backlog and create_task (no plan needed), and turns one on and off with update_task", async () => {
    await call("add_to_backlog", { title: "Ask for access", repository, manual: true });
    expect(h.services.tasks.summary(h.services.tasks.resolveId("#1")).manual).toBe(true);

    const created = await call("create_task", { title: "Sign off", repository, manual: true });
    expect(created).toContain("[Planned]");
    expect(created).toContain("Manual task: yes");

    await call("add_to_backlog", { title: "Code", repository });
    expect(await call("update_task", { task: "#3", manual: true })).toContain("Manual task: yes");
    expect(await call("update_task", { task: "#3", manual: false })).not.toContain("Manual task");
  });

  it("tags it in list_tasks and leaves out the hints meant for an agent working on it", async () => {
    const project = h.services.projects.resolve({ repository }, { autoCreate: true });
    h.services.sail.setScope("project", project.id, SAIL_START_PLANNED, { mode: "on" });
    await call("create_task", {
      title: "Sign off",
      repository,
      manual: true,
      markdown: "## Do\n- [ ] Ask legal",
    });
    await call("move_task", { task: "#1", status: "in_progress" });

    expect(await call("list_tasks", { repository })).toContain("#1 Sign off [manual]");
    const detail = await call("get_task", { task: "#1" });
    expect(detail).not.toContain("Missing links:");
    expect(detail).not.toContain("Plan progress:");
    expect(detail).not.toContain("Sail flag not set:");
  });

  it("refuses the hand-off prompt, session or thread links, and a review round", async () => {
    await call("add_to_backlog", { title: "Ask for access", repository, manual: true });
    // A cloud board starts no thread on any task: the tool answers before it looks at the task (cortexTools.ts).
    const thread = await raw("start_task_thread", { task: "#1" });
    expect(thread.error).toBe(true);
    expect(thread.text).toContain("NEEDS_RUNNER");
    // Nor does it link a session an agent names itself: only one on a machine does (below).
    const session = await raw("link", {
      task: "#1",
      agentSession: { harness: "claude-code", sessionId: crypto.randomUUID(), cwd: "C:/x" },
    });
    expect(session.error).toBe(true);
    expect(session.text).toContain("NEEDS_RUNNER");
    for (const [tool, args] of [
      ["get_handoff_prompt", { task: "#1" }],
      ["link", { task: "#1", value: "t3code://threads/env/thread-1" }],
      ["start_review", { task: "#1" }],
    ] as const) {
      const { text, error } = await raw(tool, args);
      expect(error).toBe(true);
      expect(text).toContain("manual task");
    }
  });

  it("creates one from a T3 thread without linking the thread to it", async () => {
    const t3Thread = { environmentId: "env", threadId: "thread-9" };
    await call("add_to_backlog", { title: "Ask for access", repository, manual: true, t3Thread });
    await call("create_task", { title: "Sign off", repository, manual: true, t3Thread });
    for (const ref of ["#1", "#2"]) {
      expect(h.services.tasks.summary(h.services.tasks.resolveId(ref)).links).toEqual([]);
    }
  });

  it("refuses the Sail flag", async () => {
    const { text, error } = await raw("add_to_backlog", { title: "M", repository, manual: true, sail: "on" });
    expect(error).toBe(true);
    expect(text).toContain("manual task");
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
