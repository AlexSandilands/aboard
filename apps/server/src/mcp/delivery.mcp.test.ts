import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeGithub } from "../test/fakeGithub.ts";
import { createFakeGithubApp } from "../test/fakeGithubApp.ts";
import { createTestHarness } from "../test/harness.ts";

type Harness = ReturnType<typeof createTestHarness>;

async function connect(h: Harness) {
  const client = new Client({ name: "planner", version: "1.0.0" });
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

const HINT = "Epic delivery not chosen:";
const markdown = "## Build\n- [ ] route";

const repository = "github.com/acme/app";

/** GitHub with the server's app installed on the repository: a cloud board makes an epic's branch there (ADR 0034). */
async function githubFor(h: Harness, github: ReturnType<typeof createFakeGithubApp>) {
  const app = h.integrations.githubApp!;
  const start = app.start("http://127.0.0.1:4317");
  await app.finish(github.issueCode(), new URL(start.action).searchParams.get("state")!);
  github.install({ id: 1, account: "acme", repositories: ["app"] });
}

describe("epic delivery over MCP", () => {
  let h: Harness;
  let agent: Client;
  let gh: ReturnType<typeof createFakeGithub>;
  /** The epic branches made on GitHub so far. */
  const pushed = () =>
    gh.mutations.filter((m) => m.operation === "CreateRef").map((m) => String(m.input.name).replace("refs/heads/", ""));

  const result = async (name: string, args: Record<string, unknown>) => {
    const r = (await agent.callTool({ name, arguments: args })) as CallToolResult;
    return { text: r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"), isError: r.isError === true };
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await result(name, args);
    expect(r.isError ? r.text : null).toBeNull();
    return r.text;
  };

  beforeEach(async () => {
    gh = createFakeGithub();
    const github = createFakeGithubApp({ owner: "Acme", api: gh.fetch });
    h = createTestHarness({ integrations: { githubFetch: github.fetch } });
    await githubFor(h, github);
    agent = await connect(h);
  });
  afterEach(async () => {
    await agent.close();
    h.db.close();
  });

  it("asks about delivery once an epic's tasks build on each other, until the user has chosen", async () => {
    await call("create_task", { title: "Model", repository, markdown });
    // One task: nothing to ask yet.
    expect(await call("create_epic", { title: "Checkout", repository, tasks: ["#1"] })).not.toContain(HINT);
    const planned = await call("create_task", {
      title: "Routes",
      repository,
      markdown,
      epic: "#2",
      blockedBy: ["#1"],
    });
    expect(planned).toContain(HINT);
    expect(planned).toContain('update_task(task: "#2", delivery: "integration" | "main")');
    expect(await call("epic_overview", { task: "#2" })).toContain(HINT);
    // Elsewhere it stays quiet.
    expect(await call("get_task", { task: "#3" })).not.toContain(HINT);

    expect(await call("update_task", { task: "#2", delivery: "main" })).not.toContain(HINT);
    expect(await call("set_plan", { task: "#3", markdown })).not.toContain(HINT);
    expect(await call("epic_overview", { task: "#2" })).toContain("Delivery: pull requests to the default branch");
  });

  it("asks for three planned tasks with no relations too", async () => {
    for (const title of ["A", "B", "C"]) await call("create_task", { title, repository, markdown });
    expect(await call("create_epic", { title: "Batch", repository, tasks: ["#1", "#2", "#3"] })).toContain(HINT);
  });

  it("switches an epic to an integration branch it makes on GitHub, and tells its tasks", async () => {
    await call("create_task", { title: "Model", repository, markdown });
    const created = await call("create_epic", {
      title: "One-page checkout",
      repository,
      tasks: ["#1"],
      delivery: "integration",
    });
    expect(pushed()).toEqual(["epic/2-one-page-checkout"]);
    expect(created).toContain("Delivery: integration branch epic/2-one-page-checkout");
    expect(await call("get_task", { task: "#1" })).toContain(
      "Delivery: start from epic/2-one-page-checkout and open your pull request against it",
    );
    const prompt = await call("get_handoff_prompt", { task: "#1" });
    expect(prompt).toContain("gh pr create --base epic/2-one-page-checkout");
    expect(await call("get_handoff_prompt", { task: "#2" })).toContain(
      "This epic is delivered through the integration branch `epic/2-one-page-checkout`",
    );

    // Once a task has started, there's no going back to main.
    await call("move_task", { task: "#1", status: "in_progress" });
    const back = await result("update_task", { task: "#2", delivery: "main" });
    expect(back.isError).toBe(true);
    expect(back.text).toMatch(/can't go back to pull requests to main: #1 already started/);
  });

  it("gives a Done task a follow-up prompt that points at the epic's branch until it merges", async () => {
    await call("create_task", { title: "Model", repository, markdown });
    await call("create_epic", { title: "One-page checkout", repository, tasks: ["#1"], delivery: "integration" });
    await call("move_task", { task: "#1", status: "done" });
    const open = await call("get_handoff_prompt", { task: "#1" });
    expect(open).toContain("Follow-up prompt for #1");
    expect(open).toContain("the code is on `origin/epic/2-one-page-checkout`, not on the default branch");
    expect(open).toContain("Don't move the task");
    expect(await call("get_task", { task: "#1" })).toContain(
      "Delivery: merged into epic/2-one-page-checkout, the epic's integration branch; not on the default branch yet",
    );

    await call("move_task", { task: "#2", status: "done" });
    const merged = await call("get_handoff_prompt", { task: "#1", mode: "followup" });
    expect(merged).toContain("Its code is on the default branch");
    expect(merged).not.toContain("origin/epic/");
    const after = await call("get_task", { task: "#1" });
    expect(after).not.toContain("not on the default branch yet");
    expect(after).not.toContain("open your pull request against");
  });

  it("goes back to main while nothing started, and reuses the branch when switching again", async () => {
    await call("create_epic", { title: "Checkout", repository, delivery: "integration" });
    expect(await call("update_task", { task: "#1", delivery: "main" })).not.toContain("Delivery: integration");
    expect(await call("update_task", { task: "#1", delivery: "integration" })).toContain(
      "Delivery: integration branch epic/1-checkout",
    );
    expect(pushed()).toEqual(["epic/1-checkout"]);
  });

  it("refuses delivery on a task, and says why a branch couldn't be made", async () => {
    await call("create_task", { title: "Model", repository, markdown });
    const onTask = await result("update_task", { task: "#1", delivery: "integration" });
    expect(onTask.isError).toBe(true);
    expect(onTask.text).toContain("delivery is set on an epic");
    gh.failNextMutation("Permission denied to acme/app");
    const created = await call("create_epic", { title: "Checkout", repository, delivery: "integration" });
    expect(created).toContain("Its delivery wasn't set: Couldn't make the epic's branch epic/2-checkout");
    expect(created).toContain("Permission denied");
    expect(h.services.tasks.summary(h.services.tasks.resolveId("#2")).delivery).toBeNull();
  });
});
