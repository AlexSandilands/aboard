import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";

type Harness = ReturnType<typeof createTestHarness>;
type Call = (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;

const clients: Client[] = [];
afterEach(() => Promise.all(clients.splice(0).map((client) => client.close())));

/** An MCP client of the board with a credential of its own, as an agent or the connector has. */
async function connect(h: Harness, token: string | null): Promise<{ client: Client; call: Call }> {
  const client = new Client({ name: "test-agent", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"), {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      headers.set("host", "127.0.0.1:4317");
      if (token) headers.set("authorization", `Bearer ${token}`);
      return Promise.resolve(h.request(url.pathname + url.search, { ...init, headers }));
    },
  });
  await client.connect(transport);
  clients.push(client);
  const call: Call = async (name, args) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    return { isError: result.isError ?? false, text };
  };
  return { client, call };
}

const toolNames = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name);

describe("the approval gate over MCP", () => {
  const repository = "github.com/acme/app";
  const phases = [{ title: "Build", steps: [{ title: "Write it" }] }];
  let h: Harness;
  let agent: Awaited<ReturnType<typeof connect>>;
  let connector: Awaited<ReturnType<typeof connect>>;

  beforeEach(async () => {
    h = createTestHarness({ role: "cortex" });
    agent = await connect(h, h.credential);
    connector = await connect(h, h.services.devices.add({ kind: "connector", name: "Claude" }).token);
  });

  /** The version the connector is shown on #1. */
  const version = async () =>
    /approve_task\(version: "([^"]+)"\)/.exec((await connector.call("get_task", { task: "#1" })).text)?.[1] ?? "none";

  it("offers approve_task to the connector alone", async () => {
    expect(await toolNames(connector.client)).toContain("approve_task");
    expect(await toolNames(agent.client)).not.toContain("approve_task");
    // A machine's credential opens no tools at all.
    await expect(connect(h, h.services.devices.add({ kind: "runner", name: "engine" }).token)).rejects.toThrow(
      "opens the machine API only",
    );
    await agent.call("create_task", { repository, title: "Mine", phases });
    expect((await agent.call("approve_task", { task: "#1", version: await version() })).isError).toBe(true);
    expect(h.services.tasks.summary(h.services.tasks.resolveId("#1")).gate?.approval).toBeNull();
  });

  it("records the user's spoken yes, with who passed it on and when, and says where the task came from", async () => {
    const made = await agent.call("create_task", { repository, title: "From mail", phases, cameFrom: "email" });
    expect(made.text).toContain("Approval: needed. It came from the agent or app tests, from an email.");
    expect(made.text).toContain("there is no tool for you to do it");
    const asked = await connector.call("get_task", { task: "#1" });
    expect(asked.text).toContain("the agent or app tests, from an email");
    expect(asked.text).toContain("record their yes with approve_task");
    expect((await connector.call("list_tasks", { repository })).text).toContain("needs approval");

    // What was read is what is approved: a change meanwhile has to be read too.
    const read = await version();
    await agent.call("update_task", { task: "#1", description: "And one more thing" });
    const refused = await connector.call("approve_task", { task: "#1", version: read });
    expect(refused.text).toContain("changed since it was read");
    expect((await connector.call("approve_task", { task: "#1" })).isError).toBe(true);
    const approved = await connector.call("approve_task", { task: "#1", version: await version() });
    expect(approved.text).toContain('#1 "From mail" is approved by the user, with a spoken yes to Claude.');
    expect(approved.text).toContain("It came from the agent or app tests, from an email.");
    expect(approved.text).toContain("It isn't flagged for Sail");
    const told = await agent.call("get_task", { task: "#1" });
    expect(told.text).toMatch(
      /Approval: approved by the user, with a spoken yes to Claude \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\)/,
    );
    expect(told.text).toContain("Claude: the user approved it with a spoken yes to Claude");
    expect((await agent.call("list_tasks", { repository })).text).not.toContain("needs approval");
  });

  it("takes a yes to several tasks at once from the connector, and tells nobody of it again", async () => {
    for (const title of ["One", "Two"]) await agent.call("create_task", { repository, title, phases });
    const tasks = ["#1", "#2"].map((task) => ({
      task,
      version: h.services.tasks.summary(h.services.tasks.resolveId(task)).gate!.version!,
    }));
    const approved = await connector.call("approve_task", { tasks });
    expect(approved.text).toContain("2 of 2 tasks are approved.");
    expect(approved.text).toContain('- #2 "Two" is approved by the user, with a spoken yes to Claude.');
    expect(h.services.notifications.list({ kind: "yes_passed_on" }).items).toEqual([]);
  });

  it("tells an agent when its change takes the approval back, and not for its progress", async () => {
    await agent.call("create_task", { repository, title: "Task", phases });
    await connector.call("approve_task", { task: "#1", version: await version() });
    const ticked = await agent.call("update_step", { task: "#1", step: "1.1", status: "in_progress", notes: "Going" });
    expect(ticked.text).toContain("Approval: approved");
    const flagged = await agent.call("update_task", { task: "#1", sail: "on", labels: ["ui"] });
    expect(flagged.text).toContain("Approval: approved");
    const added = await agent.call("add_steps", { task: "#1", phase: "1", steps: [{ title: "And this" }] });
    expect(added.text).toContain("Approval: needed");
    expect((await agent.call("get_task", { task: "#1" })).text).toContain(
      "tests: approval cancelled: the task changed before it started",
    );
  });

  it("asks again for one rewritten in progress before any machine had it", async () => {
    await agent.call("create_task", { repository, title: "Task", phases });
    await connector.call("approve_task", { task: "#1", version: await version() });
    await agent.call("move_task", { task: "#1", status: "in_progress" });
    const rewritten = await agent.call("update_task", { task: "#1", title: "Another" });
    expect(rewritten.text).toContain("Approval: needed.");
    expect(rewritten.text).toContain("approved by the user, with a spoken yes to Claude, and rewritten since.");
    expect((await connector.call("approve_task", { task: "#1", version: await version() })).text).toContain(
      "Approval: approved",
    );
  });

  it("says nothing on a task the gate doesn't hold, and that the user's own is approved", async () => {
    const note = await agent.call("add_to_backlog", { repository, title: "Later" });
    expect(note.text).toContain("It needs the user's approval before anything starts on it.");
    const manual = await agent.call("add_to_backlog", { repository, title: "Ask for access", manual: true });
    expect(manual.text).not.toContain("approval");
    const projectId = h.services.projects.list()[0]!.id;
    asOwner(() => h.services.tasks.create({ projectId, title: "Own" }));
    const own = await agent.call("get_task", { task: "#3" });
    expect(own.text).toContain("Approval: approved when the user created it");
    expect((await connector.call("approve_task", { task: "#2", version: "x" })).text).toContain("is a manual task");
  });
});
