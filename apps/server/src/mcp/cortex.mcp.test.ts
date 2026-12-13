import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { beforeEach, describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";

describe("MCP on a cloud server", () => {
  let client: Client;
  let h: ReturnType<typeof createTestHarness>;
  const repository = "git@github.com:acme/app.git";

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    return {
      isError: result.isError ?? false,
      text: result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"),
    };
  };

  beforeEach(async () => {
    h = createTestHarness({ role: "cortex" });
    client = new Client({ name: "test-agent", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"), {
      fetch: (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const headers = new Headers(init?.headers);
        headers.set("host", "127.0.0.1:4317");
        return Promise.resolve(h.app.request(url.pathname + url.search, { ...init, headers }));
      },
    });
    await client.connect(transport);
    return () => client.close();
  });

  it("tells agents it runs in the cloud and how to name a project", () => {
    expect(client.getInstructions()).toContain("runs in the cloud");
    expect(client.getInstructions()).toContain("git remote get-url origin");
  });

  it("creates, plans and moves a task in a project named by its repository", async () => {
    const added = await call("add_to_backlog", { repository, title: "First" });
    expect(added.text).toContain("Created a NEW project app at github.com/acme/app");
    expect((await call("add_to_backlog", { repository, title: "Second" })).text).not.toContain("NEW project");
    const phases = [{ title: "Build", steps: [{ title: "Do it" }] }];
    expect((await call("set_plan", { task: "#1", phases })).isError).toBe(false);
    h.services.settings.update({ autoReview: true });
    const moved = await call("move_task", { task: "#1", status: "in_progress" });
    expect(moved.text).toContain("In Progress");
    const review = await call("move_task", { task: "#1", status: "review" });
    expect(review.isError).toBe(false);
    expect(h.services.tasks.detail(h.services.tasks.resolveId("#1")).reviews).toEqual([]);
    const task = await call("get_task", { task: "#1" });
    expect(task.text).toContain("Project: app (github.com/acme/app)");
    expect(task.text).not.toContain("agentSession");
    expect((await call("list_tasks", { repository })).text).toContain("#2");
  });

  it("refuses a folder alone, saying to pass the repository", async () => {
    const added = await call("add_to_backlog", { workspacePath: "/home/me/app", title: "T" });
    expect(added.text).toContain("NEEDS_RUNNER");
    expect(added.text).toContain("Pass repository");
    expect((await call("board_overview", { workspacePath: "/home/me/app" })).text).toContain("NEEDS_RUNNER");
  });

  it.each([
    ["start_task_thread", { task: "#1" }],
    ["message_task_thread", { task: "#1", text: "hi" }],
    ["get_session_transcript", { task: "#1" }],
    ["start_review", { task: "#1" }],
    ["link", { task: "#1", agentSession: { harness: "claude-code", sessionId: crypto.randomUUID(), cwd: "/x" } }],
  ])("%s answers NEEDS_RUNNER", async (name, args) => {
    await call("add_to_backlog", { repository, title: "First" });
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("NEEDS_RUNNER");
  });
});
