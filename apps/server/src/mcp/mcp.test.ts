import { ACTOR_HEADER, COMMANDS } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ORCHESTRATE_BOARD_TOOLS } from "../sail/automations/orchestrate.ts";
import { IMPROVE_BOARD_TOOLS } from "../sail/automations/improveAutomations.ts";
import { CHECK_ITEM_BOARD_TOOLS } from "../sail/custom.ts";
import { MACHINE_STATUS, START_TASK_SESSION } from "./runTools.ts";

/** The board tools each run that reads untrusted text is served (its board slice, runTools.ts). */
const RUN_BOARD_SETS: Record<string, readonly string[]> = {
  orchestrate: ORCHESTRATE_BOARD_TOOLS,
  improve: IMPROVE_BOARD_TOOLS,
  checkItem: CHECK_ITEM_BOARD_TOOLS,
};

/**
 * Board tools no run that reads untrusted text is ever served: none may hand it a way past the merge gate (a task
 * flagged for auto-merge, a PR link of its choosing, findings marked away), merge, close or reshape tasks, or start
 * agents outside Sail's limits. A tool the board adds is placed here or in a set above on purpose.
 */
const NEVER_IN_A_RUN = new Set([
  // A custom automation's whole text is the user's, read before asking them about it; a run doesn't decide that.
  "get_automation",
  // Where a task runs is the user's choice, and a run can't ask them.
  "list_machines",
  // Only for a caller of Cortex's own /mcp: a run's slice doesn't register it.
  "get_task_image",
  "add_to_backlog",
  "create_task",
  "create_epic",
  "update_task",
  "move_task",
  "close_task",
  "set_plan",
  "update_plan",
  "add_steps",
  "update_step",
  "link",
  "unlink",
  "start_review",
  "submit_review",
  "resolve_finding",
  "social_read",
  "social_post",
  "draft_automation",
  "merge_task_pr",
  "start_task_thread",
  // Passes on the user's yes, which a run has nobody to hear from.
  "approve_task",
  // A run is one board's.
  "list_boards",
]);
import { createTestHarness } from "../test/harness.ts";

type Harness = ReturnType<typeof createTestHarness>;

/** Connects an SDK client to the Hono app in-process: the transport's fetch goes to app.request. */
async function connect(h: Harness, name = "test-agent") {
  const client = new Client({ name, version: "1.0.0" });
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

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = (result as CallToolResult).content;
  return content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

describe("MCP endpoint", () => {
  let h: Harness;
  let client: Client;

  beforeEach(async () => {
    h = createTestHarness();
    client = await connect(h);
  });
  afterEach(async () => {
    await client.close();
    h.db.close();
  });

  it("places every tool in or out of each run's board set, and names only tools that exist", async () => {
    // The social network's tools are registered only while it is on.
    h.services.settings.update({ socialNetwork: true });
    const listed = (await client.listTools()).tools.map((t) => t.name);
    // With those an agent isn't shown but may call, which a run is offered when it names them.
    const registered = [...new Set([...listed, ...COMMANDS.flatMap((c) => (c.mcp?.agents ? [c.mcp.name] : []))])];
    const served = new Set(Object.values(RUN_BOARD_SETS).flat());
    expect(registered.filter((name) => !served.has(name) && !NEVER_IN_A_RUN.has(name))).toEqual([]);
    for (const [set, names] of Object.entries(RUN_BOARD_SETS)) {
      // A renamed tool would otherwise drop out of the run without a word. The run-only tools aren't on /mcp.
      const runOnly = new Set<string>([START_TASK_SESSION, MACHINE_STATUS]);
      expect({ set, unknown: names.filter((n) => !runOnly.has(n) && !registered.includes(n)) }).toEqual({
        set,
        unknown: [],
      });
      expect({ set, never: names.filter((n) => NEVER_IN_A_RUN.has(n)) }).toEqual({ set, never: [] });
    }
  });

  it("records a run's writes under the actor its config pins, whatever the agent passes", async () => {
    const pinned = new Client({ name: "claude-code", version: "1.0.0" });
    await pinned.connect(
      new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"), {
        requestInit: { headers: { [ACTOR_HEADER]: "improve-automations:abc12345" } },
        fetch: (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          const headers = new Headers(init?.headers);
          headers.set("host", "127.0.0.1:4317");
          return Promise.resolve(h.request(url.pathname + url.search, { ...init, headers }));
        },
      }),
    );
    const project = h.services.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    await pinned.callTool({
      name: "add_to_backlog",
      arguments: { title: "Pinned", repository: "github.com/acme/alpha", actor: "someone-else" },
    });
    await pinned.close();
    const task = h.services.tasks.summaries({ projectId: project.id }).find((t) => t.title === "Pinned")!;
    expect(h.services.tasks.detail(task.id).events.map((e) => e.actor)).toEqual(["improve-automations:abc12345"]);
  });

  it("drives a backlog task through plan, progress, links and notes", async () => {
    const repository = "github.com/acme/proj";

    const created = await client.callTool({
      name: "add_to_backlog",
      arguments: { title: "Add dark mode", description: "Users asked for it", repository },
    });
    expect(created.isError).toBeFalsy();
    expect(text(created)).toMatch(/#\d+/);
    const number = Number(/#(\d+)/.exec(text(created))?.[1]);
    const task = `#${number}`;

    const gated = await client.callTool({ name: "move_task", arguments: { task, status: "planned" } });
    expect(gated.isError).toBe(true);
    expect(text(gated)).toContain("PLAN_REQUIRED");
    expect(text(gated)).toContain("set_plan");

    const stepless = await client.callTool({
      name: "set_plan",
      arguments: { task, phases: [{ title: "Tests", steps: [] }] },
    });
    expect(stepless.isError).toBe(true);
    expect(text(stepless)).toContain("VALIDATION");
    expect(text(stepless)).toContain("at least one step");

    const planned = await client.callTool({
      name: "set_plan",
      arguments: {
        task,
        markdown: "## Build\n- [ ] Add theme tokens\n- [ ] Wire toggle\n\n## Verify\n- [ ] Test in both themes\n",
        context: "Use CSS variables.",
      },
    });
    expect(planned.isError).toBeFalsy();
    expect(text(planned)).toContain("1.1 [ ] Add theme tokens");

    const moved = await client.callTool({ name: "move_task", arguments: { task, status: "in_progress" } });
    expect(moved.isError).toBeFalsy();
    expect(text(moved)).toContain("In Progress");

    const stepped = await client.callTool({ name: "update_step", arguments: { task, step: "1.1", status: "done" } });
    expect(stepped.isError).toBeFalsy();

    const linked = await client.callTool({
      name: "link",
      arguments: { task, value: "https://github.com/acme/app/pull/12" },
    });
    expect(linked.isError).toBeFalsy();
    expect(text(linked)).toContain("acme/app#12");

    const noted = await client.callTool({
      name: "add_note",
      arguments: { task, text: "Handover: toggle wiring next.", actor: "claude-code" },
    });
    expect(noted.isError).toBeFalsy();

    const detail = text(await client.callTool({ name: "get_task", arguments: { task } }));
    expect(detail).toContain("Add dark mode");
    expect(detail).toMatch(/\nBoard: Cortex\n/);
    expect(detail).toContain("1.1 [x] Add theme tokens");
    expect(detail).toContain("Use CSS variables.");
    expect(detail).not.toContain("Images");
    expect(detail).toContain("acme/app#12");
    expect(detail).toContain("claude-code: note: Handover: toggle wiring next.");
    expect(detail).toContain('step "Add theme tokens" todo -> done');

    const listed = text(await client.callTool({ name: "list_tasks", arguments: { repository } }));
    expect(listed).toContain(`#${number} Add dark mode`);

    const overview = text(await client.callTool({ name: "board_overview", arguments: { repository } }));
    expect(overview).toContain("In Progress 1");
  });

  describe("changing a plan that has progress", () => {
    const markdown = "## One\n- [x] a\n- [ ] b\n\n## Two\n- [ ] c\n- [ ] d\n";
    let task: string;

    beforeEach(() => {
      const project = h.services.projects.create({ repository: "github.com/acme/proj" });
      const created = h.services.tasks.create({ projectId: project.id, title: "Big task" });
      task = `#${created.number}`;
    });

    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: { task, ...args } });
      return { error: result.isError === true, body: text(result) };
    };
    const planText = async () => (await call("get_task", {})).body.replace(/ {2}\(id: [^)]+\)/g, "");

    it("refuses a set_plan that would delete finished work and says how to update instead", async () => {
      expect((await call("set_plan", { markdown })).error).toBe(false);
      // The #25 mistake: only the phase being updated is passed, so phase One would be wiped.
      const refused = await call("set_plan", { markdown: "## Two\n- [x] c\n- [x] d\n" });
      expect(refused.error).toBe(true);
      expect(refused.body).toMatch(/^CONFLICT: /);
      expect(refused.body).toContain('1.1 "a" (done)');
      expect(refused.body).toContain("update_plan");
      expect(refused.body).toContain("allowDeletes: true");
      const after = await planText();
      expect(after).toContain("1.1 [x] a");
      expect(after).toContain("1.2 [ ] b");
      expect(after).toContain("2.1 [ ] c");
    });

    it("refuses a set_plan that passes only the current phase and would drop later phases", async () => {
      await call("set_plan", { markdown });
      const one = h.services.tasks.detail(h.services.tasks.resolveId(task)).phases[0]!;
      // Phase One passed back with its ids and both steps done: untouched todos in phase Two would be dropped.
      const onlyPhaseOne = {
        phases: [
          { id: one.id, title: "One", steps: one.steps.map((s) => ({ id: s.id, title: s.title, status: "done" })) },
        ],
      };
      const refused = await call("set_plan", onlyPhaseOne);
      expect(refused.error).toBe(true);
      expect(refused.body).toMatch(/^CONFLICT: /);
      expect(refused.body).toContain('2.1 "c" (all steps of its phase are dropped)');
      expect(await planText()).toContain("2.2 [ ] d");
      expect((await call("set_plan", { ...onlyPhaseOne, allowDeletes: true })).error).toBe(false);
    });

    it("lets set_plan delete started steps with allowDeletes and lists what went", async () => {
      await call("set_plan", { markdown });
      const result = await call("set_plan", { markdown: "## Two\n- [ ] c\n", allowDeletes: true });
      expect(result.error).toBe(false);
      expect(result.body).toContain("Deleted 4 step(s): 1.1 a, 1.2 b, 2.1 c, 2.2 d.");
      expect(await planText()).toContain("1.1 [ ] c");
      // The Logbook keeps every deleted title, uncut, so the plan can be rebuilt.
      expect((await call("get_task", {})).body).toContain("deleted 4: 1.1 a, 1.2 b, 2.1 c, 2.2 d");
    });

    it("lets a first plan and a replace that only drops untouched steps through", async () => {
      const first = await call("set_plan", { markdown: "## One\n- [ ] a\n- [ ] b\n" });
      expect(first.error).toBe(false);
      expect(first.body).not.toContain("Deleted");
      // Nothing started, no notes: replacing is allowed, and the result still says what was dropped.
      const replaced = await call("set_plan", { markdown: "## One\n- [ ] x\n" });
      expect(replaced.error).toBe(false);
      expect(replaced.body).toContain("Deleted 2 step(s): 1.1 a, 1.2 b.");
    });

    it("update_plan changes nothing when one reference is bad", async () => {
      await call("set_plan", { markdown });
      const before = await planText();
      const result = await call("update_plan", {
        steps: [
          { step: "1.2", status: "done" },
          { step: "7.7", status: "done" },
        ],
      });
      expect(result.error).toBe(true);
      expect(result.body).toMatch(/^NOT_FOUND: /);
      expect(await planText()).toBe(before);
      expect((await call("update_plan", {})).body).toMatch(/^VALIDATION: /);
    });
  });

  it("update_task only moves projects through the explicit moveTo params", async () => {
    const home = h.services.projects.create({ repository: "github.com/acme/home" });
    const other = h.services.projects.create({ repository: "github.com/acme/other" });
    const task = h.services.tasks.create({ projectId: home.id, title: "Stay put" });

    // Agents habitually pass repository; it must not move the task.
    const edited = await client.callTool({
      name: "update_task",
      arguments: { task: task.id, title: "Renamed", repository: "github.com/acme/other" },
    });
    expect(edited.isError).toBeFalsy();
    expect(h.services.tasks.summary(task.id)).toMatchObject({ title: "Renamed", projectId: home.id });

    const unknown = await client.callTool({
      name: "update_task",
      arguments: { task: task.id, moveToRepository: "github.com/acme/nowhere" },
    });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toMatch(/^NOT_FOUND: /);
    expect(h.services.projects.list()).toHaveLength(2);

    const moved = await client.callTool({
      name: "update_task",
      arguments: { task: task.id, moveToRepository: "https://github.com/acme/other.git" },
    });
    expect(moved.isError).toBeFalsy();
    expect(h.services.tasks.summary(task.id).projectId).toBe(other.id);
  });

  it("has no delete tool, and says when a task was deleted rather than not found", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).not.toContain("delete_task");
    const project = h.services.projects.create({ repository: "github.com/acme/proj" });
    const task = h.services.tasks.create({ projectId: project.id, title: "Scrap me" });
    h.services.tasks.delete([task.id], {}, "user");
    const result = await client.callTool({ name: "get_task", arguments: { task: `#${task.number}` } });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(new RegExp(`^NOT_FOUND: Task #${task.number} was deleted`));
  });
});
