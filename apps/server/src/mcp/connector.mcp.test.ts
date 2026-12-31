import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import {
  COMMAND_TOOLS,
  DEVICES_PATH,
  prReviewDedupeKey,
  SAIL_REVIEW_PRS,
  type PrReviewRunOutput,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../errors.ts";
import { asRequester } from "../services/requester.ts";
import { connectApp, testMetadata } from "../test/connectApp.ts";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser } from "../test/signIn.ts";
import { READ_TOOLS } from "./boardRouting.ts";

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
      return Promise.resolve(h.request(url.pathname + url.search, { ...init, headers }));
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

// The apps' tools, written out: one that is added, lost or no longer asked about first is seen here.
const ASK_FIRST: ReadonlySet<string> = new Set([
  "approve_automation",
  "approve_task",
  "merge_task_pr",
  "message_task_thread",
  "pause_sail",
  "resume_sail",
  "retry_sail_run",
  "set_agent_limits",
  "set_plan",
  "stop_task",
  "update_cortex",
]);
/** Once the server has several boards, `list_boards` too. */
const APP_TOOLS: readonly string[] = [
  ...ASK_FIRST,
  "add_note",
  "add_steps",
  "add_to_backlog",
  "backup_status",
  "board_logbook",
  "board_overview",
  "close_task",
  "cortex_version",
  "create_board",
  "create_epic",
  "create_task",
  "draft_automation",
  "epic_overview",
  "get_automation",
  "get_task",
  "get_task_image",
  "list_machines",
  "list_projects",
  "list_tasks",
  "move_task",
  "run_backup",
  "update_plan",
  "update_step",
  "update_task",
];

describe("the tools the connector is offered", () => {
  it("has a command behind every tool there is, but the social network's", async () => {
    const board = createTestHarness();
    board.services.settings.update({ socialNetwork: true });
    const everywhere = new Set(await (await mcpClient(board, null)).names());
    const h = cortex();
    h.services.settings.update({ socialNetwork: true });
    for (const name of await (await mcpClient(h, h.credential)).names()) everywhere.add(name);
    const app = h.services.devices.add({ kind: "connector", name: "C" }).token;
    for (const name of await (await mcpClient(h, app)).names()) everywhere.add(name);
    expect([...everywhere].filter((name) => !COMMAND_TOOLS.includes(name))).toEqual(["social_post", "social_read"]);
  });

  it("never offers an app what is a coding agent's, nor another session's transcript", () => {
    for (const name of [
      "get_session_transcript",
      "start_task_thread",
      "start_review",
      "submit_review",
      "resolve_finding",
      "link",
      "unlink",
      "get_handoff_prompt",
      "suggest_change",
      "request_attention",
    ]) {
      expect(COMMAND_TOOLS).toContain(name);
      expect(APP_TOOLS).not.toContain(name);
    }
  });

  it("offers an app that signed in exactly those tools, and a coding agent's credential the rest", async () => {
    const h = cortex();
    h.services.settings.update({ socialNetwork: true });
    const app = await mcpClient(h, (await connectApp(h)).access_token);
    expect(await app.names()).toEqual([...APP_TOOLS].toSorted());
    const agent = await mcpClient(h, h.credential);
    const names = await agent.names();
    expect(names).toContain("submit_review");
    expect(names).not.toContain("approve_task");
    expect(names).not.toContain("pause_sail");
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

  it("shows the app a task's image when it asks for one", async () => {
    const h = cortex();
    const project = h.services.projects.create({ title: "Work", repository: "github.com/o/work" });
    const task = h.services.tasks.create({ projectId: project.id, title: "Fix the layout" });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const image = h.services.attachments.upload({ taskId: task.id, filename: "bug.png", mime: "image/png", bytes });
    const app = await mcpClient(h, (await connectApp(h)).access_token);
    expect(app.client.getInstructions()).toContain("get_task_image");
    expect((await app.call("get_task", { task: task.id })).text).toContain(`[id: ${image.id}]`);
    const result = await app.client.callTool({
      name: "get_task_image",
      arguments: { task: task.id, image: image.id },
    });
    expect(result.content).toContainEqual({ type: "image", mimeType: "image/png", data: bytes.toString("base64") });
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
    const heldTask = (h: Harness) => {
      const routes = [{ kind: "socket" as const, deviceId: "device-bridge" }];
      const machine = h.services.fleet.add({ instanceId: randomUUID(), name: "bridge", routes });
      const project = h.services.projects.create({ title: "Work", repository: "github.com/o/work" });
      const task = h.services.tasks.create({ projectId: project.id, title: "Ship it" });
      h.services.tasks.update(task.id, { sail: true }, "user");
      const { id: connectorId } = h.services.devices.add({ kind: "connector", name: "approver" }).device;
      asRequester({ kind: "connector", id: connectorId, name: "approver" }, () =>
        h.services.approvals.approve(task.id, h.services.tasks.summary(task.id).gate!.version ?? ""),
      );
      h.services.holds.place(task.id, machine.id, "u");
      return task;
    };

    it("turns Sail off first, then says what the machine stopped, what it left and where the work is", async () => {
      const h = cortex();
      const task = heldTask(h);
      const asked: string[] = [];
      // As fleetSync.stopHeld answers for the machine that holds it (fleet/cortex/sync.ts).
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
      expect(text).toContain("Its work stays on bridge, in the worktrees made for it, uncommitted changes included.");
      expect(h.services.holds.get(task.id)?.machineId).toBeDefined();
      const sailOff = h.services.tasks
        .detail(task.id)
        .events.find((e) => e.type === "updated" && e.actor === "Test App (app)");
      expect(sailOff).toBeDefined();
    });

    it("says nothing was stopped when the machine can't be reached, and that Sail is off", async () => {
      const h = cortex();
      heldTask(h);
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
      expect(text).toBe("Nothing was running #1 Idle. Sail is now off for #1, so it won't start again by itself.");
      expect(await (await mcpClient(h, h.credential)).names()).not.toContain("stop_task");
    });
  });

  describe("signing off what a PR reviewer asks (sail.md#sign-off)", () => {
    const ASK = "Needs a person: decide the price";
    const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    /** A task whose pull request a reviewer asked the user about. */
    const asked = (h: Harness) => {
      const project = h.services.projects.create({ title: "Work", repository: "github.com/o/work" });
      const task = h.services.tasks.create({
        projectId: project.id,
        title: "Ship it",
        links: [{ value: "https://github.com/o/work/pull/7" }],
      });
      const linkId = h.services.tasks.summary(task.id).links.find((l) => l.kind === "pr")!.id;
      const output: PrReviewRunOutput = {
        kind: "pr_review",
        linkId,
        prUrl: "https://github.com/o/work/pull/7",
        headOid: HEAD,
        round: 1,
        maxRounds: 3,
        reviewUrl: "https://github.com/o/work/pull/7#pullrequestreview-1",
        reviewId: 1,
        counts: { blocking: 1, major: 0, minor: 0, nit: 0 },
        fyi: 0,
        threshold: "major",
        actionable: 1,
        handoff: "needs_person",
        needsPerson: [ASK],
        requests: 1,
      };
      const candidate = { dedupeKey: prReviewDedupeKey(linkId, HEAD, "default"), summary: "review", taskId: task.id };
      const run = h.services.sail.record({ automation: SAIL_REVIEW_PRS, candidate, dryRun: false })!;
      h.services.sail.start(run.id);
      h.services.sail.finish(run.id, { output: { ...output }, needsAttention: true });
      h.services.sail.setScope("project", project.id, SAIL_REVIEW_PRS, { mode: "on" });
      h.services.links.setSnapshot(linkId, {
        state: "open",
        title: "Ship it",
        checks: "passing",
        reviewDecision: null,
        mergeable: "mergeable",
        headRef: "feat/ship",
        baseRef: "main",
        updatedAt: null,
        headOid: HEAD,
      });
      return task;
    };
    const signedOff = (h: Harness, id: string) => (h.services.tasks.summary(id).signOffs ?? []).map((s) => s.request);
    const path = (id: string) => `/api/tasks/${id}/sign-off`;
    const askOn = (h: Harness, id: string, request = ASK) => ({
      requests: [{ linkId: h.services.tasks.summary(id).links.find((l) => l.kind === "pr")!.id, request }],
    });
    const headers = { host: "127.0.0.1:4317", "content-type": "application/json" };

    it("is refused to an agent: its Never signs nothing off, and the board's button is not its to press", async () => {
      const h = cortex();
      const task = asked(h);
      const agent = await mcpClient(h, h.credential);
      expect((await agent.call("update_task", { task: task.id, checkWithUser: "never" })).isError).toBe(false);
      expect(h.services.tasks.summary(task.id).autoMerge).toBe(true);
      expect(signedOff(h, task.id)).toEqual([]);
      const post = { method: "POST", body: JSON.stringify(askOn(h, task.id)) };
      expect((await h.request(path(task.id), { ...post, headers })).status).toBe(403);
      // Nor the app's credential on that route: it passes the user's word on with update_task.
      const { access_token: key } = await connectApp(h);
      const asApp = { ...headers, authorization: `Bearer ${key}` };
      expect((await h.app.request(path(task.id), { ...post, headers: asApp })).status).toBe(403);
      expect(signedOff(h, task.id)).toEqual([]);
    });

    it("is the user's through the app they talk to, by setting Never", async () => {
      const h = cortex();
      const task = asked(h);
      const app = await mcpClient(h, (await connectApp(h)).access_token);
      const agent = await mcpClient(h, h.credential);
      // The app is told it may pass the yes on; an agent, to leave it to them.
      expect((await app.call("get_task", { task: task.id })).text).toContain("by telling you yes to checkWithUser");
      expect((await agent.call("get_task", { task: task.id })).text).toContain("so leave these to them");
      expect((await app.call("update_task", { task: task.id, checkWithUser: "never" })).isError).toBe(false);
      expect(signedOff(h, task.id)).toEqual([ASK]);
      expect((await app.call("get_task", { task: task.id })).text).toContain(
        "the user signed off what a reviewer asked: decide the price",
      );
    });

    it("is the user's on the board, by the button or by setting Never", async () => {
      const h = cortex();
      const task = asked(h);
      const browser = await signInBrowser(h);
      const unasked = await browser.request(path(task.id), {
        method: "POST",
        json: askOn(h, task.id, "Something else"),
      });
      expect(unasked.status).toBe(409);
      const res = await browser.request(path(task.id), { method: "POST", json: askOn(h, task.id) });
      expect(res.status).toBe(200);
      expect(signedOff(h, task.id)).toEqual([ASK]);

      const other = cortex();
      const again = asked(other);
      const page = await signInBrowser(other);
      const json = { autoMerge: true };
      expect((await page.request(`/api/tasks/${again.id}`, { method: "PATCH", json })).status).toBe(200);
      expect(signedOff(other, again.id)).toEqual([ASK]);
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
