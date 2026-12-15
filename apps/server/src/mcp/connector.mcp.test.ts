import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { DEVICES_PATH } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../errors.ts";
import { asRequester } from "../services/requester.ts";
import { connectApp, testMetadata } from "../test/connectApp.ts";
import { createTestHarness } from "../test/harness.ts";
import { READ_TOOLS } from "./boardRouting.ts";
import { ASK_FIRST, CONNECTOR_TOOLS, LEFT_OUT_OF_CONNECTOR } from "./connectorTools.ts";

// The assistant the owner talks to, connected by signing in (ADR 0035), as it sees the board over /mcp.

type Harness = ReturnType<typeof createTestHarness>;

const clients: Client[] = [];
beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  vi.restoreAllMocks();
});

export async function mcpClient(h: Harness, token: string | null, name = "test-app", path = "/mcp") {
  const client = new Client({ name, version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:4317${path}`), {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      headers.set("host", "127.0.0.1:4317");
      if (token) headers.set("authorization", `Bearer ${token}`);
      return Promise.resolve(h.app.request(url.pathname + url.search, { ...init, headers }));
    },
  });
  await client.connect(transport);
  clients.push(client);
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name: tool, arguments: args })) as CallToolResult;
    const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    return { isError: result.isError ?? false, text };
  };
  return { client, call, names: async () => (await client.listTools()).tools.map((tool) => tool.name).toSorted() };
}

const cortex = () => createTestHarness({ role: "cortex", readClientMetadata: testMetadata });

describe("the tools the connector is offered", () => {
  it("puts every tool of the board on one side of the list or the other", async () => {
    const board = createTestHarness();
    board.services.settings.update({ socialNetwork: true });
    const everywhere = new Set(await (await mcpClient(board, null)).names());
    const h = cortex();
    h.services.settings.update({ socialNetwork: true });
    for (const name of await (await mcpClient(h, h.credential)).names()) everywhere.add(name);
    for (const name of await (
      await mcpClient(h, h.services.devices.add({ kind: "connector", name: "C" }).token)
    ).names()) {
      everywhere.add(name);
    }
    const placed = new Set([...CONNECTOR_TOOLS, ...LEFT_OUT_OF_CONNECTOR.keys()]);
    expect([...everywhere].filter((name) => !placed.has(name))).toEqual([]);
    expect([...CONNECTOR_TOOLS].filter((name) => LEFT_OUT_OF_CONNECTOR.has(name))).toEqual([]);
  });

  it("offers an app that signed in exactly the list, and a coding agent's credential the rest", async () => {
    const h = cortex();
    h.services.settings.update({ socialNetwork: true });
    const app = await mcpClient(h, (await connectApp(h)).access_token);
    // list_boards is there once the server has several boards.
    expect(await app.names()).toEqual([...CONNECTOR_TOOLS].filter((name) => name !== "list_boards").toSorted());
    const agent = await mcpClient(h, h.credential);
    const names = await agent.names();
    expect(names).toContain("start_task_thread");
    expect(names).not.toContain("approve_task");
  });

  it("tells the app what it is for, not what a coding agent does", async () => {
    const h = cortex();
    const app = await mcpClient(h, (await connectApp(h)).access_token);
    const told = app.client.getInstructions() ?? "";
    expect(told).toContain("an assistant the user talks to");
    expect(told).toContain("Only on the user's own yes");
    expect(told).not.toMatch(/workspacePath \(your cwd|agentSession|NEEDS_RUNNER/);
    const agent = await mcpClient(h, h.credential);
    expect(agent.client.getInstructions()).toContain("workspacePath");
  });

  it("says of every tool whether it reads, changes or can't be undone, and to ask before the last", async () => {
    const h = cortex();
    const app = await mcpClient(h, (await connectApp(h)).access_token);
    const { tools } = await app.client.listTools();
    for (const tool of tools) {
      const kind = tool.annotations?.readOnlyHint
        ? "reads"
        : tool.annotations?.destructiveHint === true
          ? "ask first"
          : tool.annotations?.destructiveHint === false
            ? "changes"
            : "unsaid";
      expect([tool.name, kind]).toEqual([
        tool.name,
        READ_TOOLS.has(tool.name) ? "reads" : ASK_FIRST.has(tool.name) ? "ask first" : "changes",
      ]);
      expect(tool.annotations?.openWorldHint).toBe(tool.name === "merge_task_pr");
    }
    const unwarned = tools.filter((t) => ASK_FIRST.has(t.name) && !t.description?.includes("Ask the user first"));
    expect(unwarned.map((t) => t.name)).toEqual([]);
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["merge_task_pr", "approve_task"]));
  });

  it("names the app in the Logbook by its credential, whatever it says it is", async () => {
    const h = cortex();
    const project = h.services.projects.create({ title: "Work", repository: "github.com/o/work" });
    const task = h.services.tasks.create({ projectId: project.id, title: "Ship it" });
    const app = await mcpClient(h, (await connectApp(h)).access_token, "Claimed Client");
    const { tools } = await app.client.listTools();
    expect(tools.filter((tool) => tool.inputSchema.properties?.actor).map((tool) => tool.name)).toEqual([]);
    expect((await app.call("add_note", { task: task.id, text: "Asked about it", actor: "Alex" })).isError).toBe(false);
    expect((await app.call("update_task", { task: task.id, sail: "on", actor: "Sail" })).isError).toBe(false);
    const actors = h.services.tasks
      .detail(task.id)
      .events.filter((e) => e.type !== "created")
      .map((e) => e.actor);
    expect(actors.length).toBeGreaterThan(1);
    expect(new Set(actors)).toEqual(new Set(["Test App (app)"]));
  });

  describe("stopping a task", () => {
    const heldTask = (h: Harness, branch: string | null = "t3/ship-it") => {
      const routes = [{ kind: "direct" as const, url: "http://bridge.test:4318" }];
      const machine = h.services.fleet.add({ instanceId: randomUUID(), name: "bridge", routes });
      const project = h.services.projects.create({ title: "Work", repository: "github.com/o/work" });
      const task = h.services.tasks.create({ projectId: project.id, title: "Ship it" });
      h.services.tasks.update(task.id, { sail: true }, "user");
      const { id: connectorId } = h.services.devices.add({ kind: "connector", name: "approver" }).device;
      asRequester({ kind: "connector", id: connectorId, name: "approver" }, () =>
        h.services.approvals.approve(task.id, h.services.tasks.summary(task.id).gate!.version ?? ""),
      );
      h.services.holds.confirm(task.id, machine.id, h.services.holds.prepare(task.id, machine.id, null).state, 0, "u");
      if (branch) h.services.holds.seenOnBranch(task.id, machine.id, branch);
      return task;
    };

    it("turns Sail off first, then says what the machine stopped, what it left and where the work is", async () => {
      const h = cortex();
      const task = heldTask(h);
      const asked: string[] = [];
      // As fleetSync.stopHeld answers for the machine that holds it (integrations/fleet/sync.ts).
      vi.spyOn(h.integrations, "stopTask").mockImplementation((id) => {
        asked.push(id);
        // Sail is already off by the time the machine is asked.
        expect(h.services.tasks.summary(id).sail).toBe(false);
        return Promise.resolve({ stopped: ["Sail's run", "the T3 Code thread"], left: ["a session in ~/work"] });
      });
      const app = await mcpClient(h, (await connectApp(h)).access_token);
      const { isError, text } = await app.call("stop_task", { task: "#1" });
      expect([isError, text]).toEqual([false, expect.any(String)]);
      expect(asked).toEqual([task.id]);
      expect(text).toContain("Stopped on bridge for #1 Ship it: Sail's run; the T3 Code thread.");
      expect(text).toContain("Left running: a session in ~/work.");
      expect(text).toContain("Sail is now off for #1");
      expect(text).toContain("on the branch t3/ship-it, uncommitted changes included");
      expect(h.services.holds.get(task.id)?.machineId).toBeDefined();
      const sailOff = h.services.tasks
        .detail(task.id)
        .events.find((e) => e.type === "updated" && e.actor === "Test App (app)");
      expect(sailOff).toBeDefined();
    });

    it("says nothing was stopped when the machine can't be reached, and that Sail is off", async () => {
      const h = cortex();
      heldTask(h, null);
      vi.spyOn(h.integrations, "stopTask").mockRejectedValue(
        new AppError("CONFLICT", "bridge can't be reached, so nothing was stopped: bridge is offline"),
      );
      const app = await mcpClient(h, (await connectApp(h)).access_token);
      const { isError, text } = await app.call("stop_task", { task: "#1" });
      expect([isError, text]).toEqual([true, expect.any(String)]);
      expect(text).toContain("bridge can't be reached, so nothing was stopped: bridge is offline.");
      expect(text).toContain("Sail is now off for #1");
    });

    it("answers plainly for a task that runs nowhere, and isn't offered to a coding agent", async () => {
      const h = cortex();
      const project = h.services.projects.create({ title: "Work", repository: "github.com/o/work" });
      h.services.tasks.create({ projectId: project.id, title: "Idle" });
      const app = await mcpClient(h, (await connectApp(h)).access_token);
      const { isError, text } = await app.call("stop_task", { task: "#1" });
      expect(isError).toBe(false);
      expect(text).toBe(
        "Nothing is running #1 Idle: no machine holds it. Sail is now off for #1, so it won't start again by itself.",
      );
      expect(await (await mcpClient(h, h.credential)).names()).not.toContain("stop_task");
    });
  });

  it("signs an app in and leaves it the board's tools only: no transcripts, no devices", async () => {
    const h = cortex();
    const { access_token: key } = await connectApp(h);
    const app = await mcpClient(h, key);
    expect(await app.names()).toContain("stop_task");
    expect(await app.names()).not.toContain("get_session_transcript");
    const transcript = await app.call("get_session_transcript", { task: "#1" });
    expect(transcript.isError).toBe(true);
    const headers = { host: "127.0.0.1:4317", authorization: `Bearer ${key}` };
    expect((await h.app.request(DEVICES_PATH, { headers })).status).toBe(403);
    const device = h.services.devices.list().find((d) => d.kind === "connector");
    const revoke = await h.app.request(`${DEVICES_PATH}/${device!.id}`, { method: "DELETE", headers });
    expect(revoke.status).toBe(403);
    expect(h.services.devices.list().some((d) => d.id === device!.id)).toBe(true);
  });

  it("refuses a left-out tool by name", async () => {
    const h = cortex();
    const app = await mcpClient(h, (await connectApp(h)).access_token);
    const { isError, text } = await app.call("get_session_transcript", { task: "#1" });
    expect(isError).toBe(true);
    expect(text).toContain("not found");
  });
});
