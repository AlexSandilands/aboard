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
        headers.set("authorization", `Bearer ${h.credential}`);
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

  it("reads no image by path, and lists a task's images by URL", async () => {
    await call("add_to_backlog", { repository, title: "First", labels: ["ui"] });
    const phases = [{ title: "Build", steps: [{ title: "Do it" }] }];
    const planned = await call("set_plan", { task: "#1", phases });
    expect(planned.text).not.toContain("Missing screen capture step");
    // A file this host has, which an agent elsewhere can't mean.
    const attached = await call("update_step", { task: "#1", step: "1.1", images: [import.meta.filename] });
    expect(attached.text).toContain("NEEDS_RUNNER");

    const taskId = h.services.tasks.resolveId("#1");
    const bytes = Buffer.from("iVBORw0KGgo=", "base64");
    const image = h.services.attachments.upload({ taskId, filename: "bug.png", mime: "image/png", bytes });
    const { text } = await call("get_task", { task: "#1" });
    expect(text).toContain(`http://127.0.0.1:4317/api/attachments/${image.id} (bug.png`);
    expect((await h.request(`/api/attachments/${image.id}`)).status).toBe(200);
    expect((await call("move_task", { task: "#1", status: "review" })).text).not.toContain("screenshot");
  });

  it("doesn't have the user choose an integration branch it can't make", async () => {
    const epic = await call("create_epic", { repository, title: "Epic" });
    expect(epic.isError).toBe(false);
    const phases = [{ title: "Build", steps: [{ title: "Do it" }] }];
    await call("create_task", { repository, title: "One", epic: "#1", phases });
    const second = await call("create_task", { repository, title: "Two", epic: "#1", blockedBy: ["#2"], phases });
    expect(second.isError).toBe(false);
    expect(second.text).not.toContain("Epic delivery not chosen");
  });

  it("takes a computer's task without the review round it was waiting on", async () => {
    const board = createTestHarness();
    const project = board.services.projects.create({ title: "App", repository });
    const task = board.services.tasks.create({ title: "First", projectId: project.id });
    const round = () => board.services.reviews.openRound(task.id, { trigger: "manual", actor: "agent", force: true });
    round();
    const finding = { severity: "major" as const, title: "Off by one" };
    board.services.reviews.submit(task.id, { summary: "One bug", findings: [finding] }, "reviewer");
    round();

    const target = h.services.projects.create({ repository });
    const [imported] = h.services.backup.importTasks(board.services.backup.dump(), [task.id], {
      mode: "copy",
      projectMap: { [project.id]: target.id },
      source: { folder: "laptop", instanceId: "laptop-id" },
      machineName: "cloud",
      info: { remotes: {}, busyTaskIds: [] },
      remotes: new Map(),
      attachmentsFrom: null,
      actor: "user",
    });
    expect(imported).toMatchObject({ ok: true });
    expect(h.services.reviews.list(task.id).map((r) => r.status)).toEqual(["submitted"]);
    expect((await call("get_task", { task: "#1" })).text).not.toContain("start_review");
    const resolved = await call("resolve_finding", { task: "#1", finding: "R1.1", status: "fixed" });
    expect(resolved.text).toContain("No blocking or major findings are open.");
    expect(resolved.text).not.toContain("start_review");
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
    ["draft_automation", { automation: {} }],
    ["link", { task: "#1", agentSession: { harness: "claude-code", sessionId: crypto.randomUUID(), cwd: "/x" } }],
  ])("%s answers NEEDS_RUNNER", async (name, args) => {
    await call("add_to_backlog", { repository, title: "First" });
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("NEEDS_RUNNER");
  });
});
