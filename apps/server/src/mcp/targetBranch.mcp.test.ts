import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { taskTarget, type TaskDetail } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeGithub, fakePr } from "../test/fakeGithub.ts";
import { createFakeGithubApp } from "../test/fakeGithubApp.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner, signInBrowser } from "../test/signIn.ts";

const repository = "github.com/acme/app";
const markdown = "## Build\n- [ ] route";

describe("target branches", () => {
  let h: ReturnType<typeof createTestHarness>;
  let agent: Client;
  let gh: ReturnType<typeof createFakeGithub>;
  let browser: Awaited<ReturnType<typeof signInBrowser>>;

  const result = async (name: string, args: Record<string, unknown>) => {
    const r = (await agent.callTool({ name, arguments: args })) as CallToolResult;
    return { text: r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"), isError: r.isError === true };
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await result(name, args);
    expect(r.isError ? r.text : null).toBeNull();
    return r.text;
  };
  const refused = async (name: string, args: Record<string, unknown>) => {
    const r = await result(name, args);
    expect(r.isError).toBe(true);
    return r.text;
  };
  const task = (ref: string) => h.services.tasks.detail(h.services.tasks.resolveId(ref));
  const target = (ref: string) => taskTarget(task(ref));
  const byUser = async (method: string, path: string, json: unknown) => browser.request(path, { method, json });
  const projectId = () => h.services.projects.list()[0]!.id;

  beforeEach(async () => {
    gh = createFakeGithub();
    gh.branches.set(
      "acme/app",
      new Map([
        ["main", "m"],
        ["develop", "d"],
        ["release/4", "r"],
        ["feat/login", "f"],
      ]),
    );
    const github = createFakeGithubApp({ owner: "Acme", api: gh.fetch });
    h = createTestHarness({ integrations: { githubFetch: github.fetch } });
    const app = h.integrations.githubApp!;
    const start = app.start("http://127.0.0.1:4317");
    await app.finish(github.issueCode(), new URL(start.action).searchParams.get("state")!);
    github.install({ id: 1, account: "acme", repositories: ["app"] });
    browser = await signInBrowser(h);
    agent = new Client({ name: "planner", version: "1.0.0" });
    await agent.connect(
      new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"), {
        fetch: (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          return Promise.resolve(h.request(url.pathname + url.search, { ...init }));
        },
      }),
    );
  });
  afterEach(async () => {
    await agent.close();
    h.db.close();
  });

  it("are set while planning, by the task, and by its project for the rest", async () => {
    await call("create_task", { title: "Own", repository, markdown, targetBranch: "release/4" });
    await call("add_to_backlog", { title: "Follows", repository });
    expect((await byUser("PATCH", `/api/projects/${projectId()}`, { targetBranch: "develop" })).status).toBe(200);
    expect(target("#1")).toMatchObject({ branch: "release/4", source: "task" });
    expect(target("#2")).toMatchObject({ branch: "develop", source: "project" });
    expect(await call("get_task", { task: "#1" })).toContain(
      "Target: release/4 (set on this task). Start from origin/release/4 and open your pull request against it",
    );
    expect(await call("get_task", { task: "#2" })).toContain("Target: develop (this project's default). Start from");
    await call("update_task", { task: "#1", targetBranch: null });
    expect(target("#1")).toMatchObject({ branch: "develop", source: "project" });
  });

  it("have to exist on GitHub, and be a name git and a command take", async () => {
    expect(await refused("add_to_backlog", { title: "A", repository, targetBranch: "nope" })).toMatch(
      /acme\/app has no branch nope on GitHub/,
    );
    expect(h.services.tasks.summaries()).toEqual([]);
    await call("add_to_backlog", { title: "A", repository });
    for (const bad of ["a b", "x$(id)", "a;b", "-x", "a..b"]) {
      expect(await refused("update_task", { task: "#1", targetBranch: bad })).toMatch(/can't be a target branch/);
    }
    // GitHub matches names by case; the board doesn't take one for another.
    expect(await refused("update_task", { task: "#1", targetBranch: "Develop" })).toMatch(/no branch Develop/);
    const project = await byUser("PATCH", `/api/projects/${projectId()}`, { targetBranch: "nope" });
    expect(project.status).toBe(400);
    expect(target("#1").branch).toBeNull();
  });

  it("can't be the branch another open task's own work is on, until that task is done", async () => {
    await call("add_to_backlog", { title: "Login", repository });
    await call("add_to_backlog", { title: "Next", repository });
    const other = task("#1");
    const link = h.services.links.add(other.id, { value: "https://github.com/acme/app/pull/7" }, "agent");
    h.services.links.setSnapshot(link.id, {
      state: "open",
      title: "Login",
      checks: "none",
      reviewDecision: null,
      mergeable: "mergeable",
      headRef: "feat/login",
      updatedAt: null,
    });
    expect(await refused("update_task", { task: "#2", targetBranch: "feat/login" })).toMatch(
      /feat\/login is the branch #1's own work is on/,
    );
    expect(await refused("update_task", { task: "#1", targetBranch: "feat/login" })).toMatch(/can't be its target too/);
    expect(
      await refused("create_epic", { title: "E", repository, delivery: "main", deliveryBranch: "develop" }),
    ).toMatch(/goes with delivery/);
    h.services.tasks.close(other.id, { resolution: "wont_do" }, "user");
    await call("update_task", { task: "#2", targetBranch: "feat/login" });
    expect(target("#2").branch).toBe("feat/login");
  });

  it("need approving again when an agent changes them, and not when the user does", async () => {
    await call("create_task", { title: "A", repository, markdown });
    const id = task("#1").id;
    const approve = () => asOwner(() => h.services.approvals.approve(id, task("#1").gate!.version!));
    const before = task("#1").gate!.version;
    approve();
    await call("update_task", { task: "#1", targetBranch: "develop" });
    expect(task("#1").gate).toMatchObject({ approval: null, needed: true });
    // What the owner says yes to names the branch.
    expect(task("#1").gate!.version).not.toBe(before);
    approve();
    const changed = await byUser("PATCH", `/api/tasks/${id}`, { targetBranch: "release/4" });
    expect(((await changed.json()) as TaskDetail).targetBranch).toBe("release/4");
    expect(task("#1").gate!.approval).not.toBeNull();
    // An epic an agent puts on an existing branch sends its tasks there: that needs the owner's yes too.
    await call("update_task", { task: "#1", targetBranch: null });
    approve();
    await call("create_epic", { title: "E", repository, tasks: ["#1"] });
    expect(task("#1").gate!.approval).not.toBeNull();
    await call("update_task", { task: "#2", delivery: "integration", deliveryBranch: "develop" });
    expect(task("#1").gate!.approval).toBeNull();
  });

  it("are the user's alone to change once the task has started", async () => {
    await call("create_task", { title: "A", repository, markdown, targetBranch: "develop" });
    const id = task("#1").id;
    asOwner(() => h.services.approvals.approve(id, task("#1").gate!.version!));
    h.services.tasks.move(id, { status: "in_progress" }, "agent");
    expect(await refused("update_task", { task: "#1", targetBranch: "release/4" })).toMatch(
      /#1 has started, so only the user can change the branch it goes into/,
    );
    expect(await refused("update_task", { task: "#1", targetBranch: null })).toMatch(/only the user/);
    // A program with its own credential is no user either, and neither is moving it away.
    const program = await h.request(`/api/tasks/${id}`, { method: "PATCH", json: { targetBranch: "release/4" } });
    expect(program.status).toBe(400);
    h.services.projects.create({ title: "Other", repository: "github.com/acme/other" });
    expect(await refused("update_task", { task: "#1", moveToRepository: "github.com/acme/other" })).toMatch(
      /only the user/,
    );
    expect(target("#1").branch).toBe("develop");
    expect((await byUser("PATCH", `/api/tasks/${id}`, { targetBranch: "release/4" })).status).toBe(200);
    expect(target("#1").branch).toBe("release/4");
  });

  it("stay the user's to change after an agent moves the started task back to Planned", async () => {
    await call("create_task", { title: "A", repository, markdown, targetBranch: "develop" });
    await call("create_task", { title: "B", repository, markdown });
    await call("create_epic", { title: "E", repository, tasks: ["#2"], delivery: "integration" });
    for (const ref of ["#1", "#2"]) {
      h.services.tasks.move(task(ref).id, { status: "in_progress" }, "agent");
      await call("move_task", { task: ref, status: "planned" });
    }
    expect(await refused("update_task", { task: "#1", targetBranch: "release/4" })).toMatch(/only the user/);
    const develop = { task: "#3", delivery: "integration", deliveryBranch: "develop" };
    expect(await refused("update_task", develop)).toMatch(/#2 already started, so only the user/);
    expect(await refused("update_task", { task: "#3", delivery: "main" })).toMatch(/#2 already started/);
    expect(target("#1").branch).toBe("develop");
    expect(target("#2").branch).toBe("epic/3-e");
    const id = task("#1").id;
    expect((await byUser("PATCH", `/api/tasks/${id}`, { targetBranch: "release/4" })).status).toBe(200);
  });

  it("can't be changed for a started task by moving it between epics and projects either", async () => {
    await call("create_task", { title: "A", repository, markdown });
    await call("create_epic", { title: "E", repository, tasks: ["#1"], delivery: "integration" });
    await byUser("PATCH", `/api/projects/${projectId()}`, { targetBranch: "develop" });
    h.services.tasks.move(task("#1").id, { status: "in_progress" }, "agent");
    expect(await refused("update_task", { task: "#1", epic: null })).toMatch(
      /only the user can change the branch it goes into, on the board \(epic #2 is delivered through epic\/2-e\)/,
    );
    expect(target("#1").branch).toBe("epic/2-e");
    // Onto a branch the board makes is fine: the user merges that one themself.
    await call("create_task", { title: "B", repository, markdown });
    h.services.tasks.move(task("#3").id, { status: "in_progress" }, "agent");
    expect(target("#3").branch).toBe("develop");
    await call("update_task", { task: "#3", epic: "#2" });
    expect(target("#3").branch).toBe("epic/2-e");
    expect((await byUser("PATCH", `/api/tasks/${task("#1").id}`, { epicId: null })).status).toBe(200);
    expect(target("#1").branch).toBe("develop");
  });

  it("can't be changed for a started task by moving it to another project", async () => {
    await call("create_task", { title: "A", repository, markdown });
    const own = projectId();
    await byUser("PATCH", `/api/projects/${own}`, { targetBranch: "develop" });
    const general = h.services.projects.general().id;
    const other = h.services.projects.create({ title: "Other", repository: "github.com/acme/other" }).id;
    const move = { task: "#1", moveToProjectId: other };
    h.services.tasks.move(task("#1").id, { status: "in_progress" }, "agent");
    // With nothing to merge yet it is only filed under the wrong project.
    await call("update_task", move);
    await call("update_task", { ...move, moveToProjectId: own });
    await call("link", { task: "#1", value: "https://github.com/acme/app/pull/7" });
    const only = /only the user can move it to a project of another repository, on the board/;
    expect(await refused("update_task", move)).toMatch(only);
    expect(await refused("update_task", { ...move, moveToProjectId: general })).toMatch(only);
    // An epic takes its tasks along.
    await call("create_epic", { title: "E", repository, tasks: ["#1"] });
    expect(await refused("update_task", { ...move, task: "#2" })).toMatch(only);
    expect(task("#1").projectId).toBe(own);
    expect((await byUser("PATCH", `/api/tasks/${task("#1").id}`, { projectId: other })).status).toBe(200);
  });

  it("keep the approval when the user picks the epic's branch themself", async () => {
    await call("create_task", { title: "A", repository, markdown });
    await call("create_epic", { title: "E", repository, tasks: ["#1"] });
    const id = task("#1").id;
    asOwner(() => h.services.approvals.approve(id, task("#1").gate!.version!));
    const set = { delivery: "integration", branch: "develop" };
    expect((await byUser("PUT", `/api/tasks/${task("#2").id}/delivery`, set)).status).toBe(200);
    expect(target("#1").branch).toBe("develop");
    expect(task("#1").gate).toMatchObject({ needed: false, version: null });
  });

  it("lets an epic use a branch that exists, for its tasks, without making or taking the default branch", async () => {
    await call("add_to_backlog", { title: "A", repository });
    await call("create_epic", {
      title: "Release",
      repository,
      tasks: ["#1"],
      delivery: "integration",
      deliveryBranch: "release/4",
    });
    expect(gh.mutations.filter((m) => m.operation === "CreateRef")).toEqual([]);
    expect(target("#1")).toEqual({ branch: "release/4", source: "epic", boardMade: false });
    const other = { title: "Other", repository, delivery: "integration" };
    expect(await call("create_epic", { ...other, deliveryBranch: "release/4" })).toMatch(
      /wasn't set: release\/4 is epic #2's branch/,
    );
    expect(await call("create_epic", { ...other, deliveryBranch: "main" })).toMatch(/main is the default branch/);
    expect(await call("create_epic", { ...other, deliveryBranch: "gone" })).toMatch(/no branch gone/);
    // Back to a branch of the board's own while nothing has started.
    const id = task("#2").id;
    await byUser("PUT", `/api/tasks/${id}/delivery`, { delivery: "integration", branch: null });
    expect(target("#1")).toEqual({ branch: "epic/2-release", source: "epic", boardMade: true });
  });

  it("links an existing branch's open pull request into the default branch on the epic, and no other", async () => {
    gh.prs.set("acme/app#4", fakePr({ headRefName: "release/4", baseRefName: "develop" }));
    gh.prs.set("acme/app#5", fakePr({ headRefName: "release/4", baseRefName: "main" }));
    const delivery = { repository, delivery: "integration" };
    await call("create_epic", { ...delivery, title: "Release", deliveryBranch: "release/4" });
    await call("create_epic", { ...delivery, title: "No PR yet", deliveryBranch: "develop" });
    expect(task("#1").links.map((l) => l.url)).toEqual(["https://github.com/acme/app/pull/5"]);
    expect(task("#2").links).toEqual([]);
    expect(gh.mutations).toEqual([]);
  });

  it("keeps a started epic's tasks on their branch, and agents from moving started work onto another", async () => {
    await call("create_task", { title: "A", repository, markdown });
    await call("create_task", { title: "Loose", repository, markdown });
    await call("create_epic", {
      title: "Release",
      repository,
      tasks: ["#1"],
      delivery: "integration",
      deliveryBranch: "release/4",
    });
    for (const ref of ["#1", "#2"]) h.services.tasks.move(task(ref).id, { status: "in_progress" }, "user");
    expect(await refused("update_task", { task: "#3", delivery: "integration", deliveryBranch: "develop" })).toMatch(
      /can't move to develop: #1 already started from release\/4/,
    );
    expect(await refused("update_task", { task: "#2", epic: "#3" })).toMatch(/epic #3 is delivered through release\/4/);
    expect(await refused("update_task", { task: "#1", epic: null })).toMatch(/only the user/);
  });

  it("lists the branches to pick from", async () => {
    await call("add_to_backlog", { title: "A", repository });
    const read = await browser.request(`/api/projects/${projectId()}/branches?query=e`);
    expect(await read.json()).toEqual({
      defaultBranch: "main",
      branches: ["develop", "release/4", "feat/login"],
      more: false,
    });
  });

  it("drops a target when the task moves to another repository's project", async () => {
    await call("add_to_backlog", { title: "A", repository, targetBranch: "develop" });
    h.services.projects.create({ title: "Other", repository: "github.com/acme/other" });
    await call("update_task", { task: "#1", moveToRepository: "github.com/acme/other" });
    expect(target("#1").branch).toBeNull();
    expect(task("#1").events.some((e) => e.type === "target_changed")).toBe(true);
  });

  it("refuses one on an epic, and on a manual task", async () => {
    await call("add_to_backlog", { title: "Sign-off", repository, manual: true });
    await call("create_epic", { title: "E", repository });
    expect(await refused("update_task", { task: "#1", targetBranch: "develop" })).toMatch(/manual task/);
    expect(await refused("update_task", { task: "#2", targetBranch: "develop" })).toMatch(
      /no target branch of its own/,
    );
  });
});
