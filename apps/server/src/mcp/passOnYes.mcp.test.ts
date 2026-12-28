import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardMcpUrl, forRun } from "../config.ts";
import { CarriedTask, isUnapproved, TaskApproval, TaskGate, TaskSummary } from "@repo/contracts";
import { z } from "zod";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { managingBrowser } from "../test/signIn.ts";
import { createMachineToolCaller } from "./server.ts";

// An agent on a machine that passes on the owner's yes, where they let it (ADR 0056): the real switch, sent to the real
// runner, whose agents' calls run on Cortex.

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const repository = "github.com/acme/app";
const phases = [{ title: "Build", steps: [{ title: "Write it" }] }];

async function setup() {
  vi.spyOn(console, "info").mockImplementation(() => {});
  const pair = await createBoardAndRunner({ boardRole: "cortex" });
  closers.push(pair.stop);
  const { board, runner, machine } = pair;
  board.services.projects.create({ title: "App", repository });
  const owner = await managingBrowser(board);

  /** An agent on the machine, connected as its app does each time: the tools are those listed now. */
  const connect = async (url = "http://127.0.0.1:4318/mcp") => {
    const client = new Client({ name: "claude-code", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      fetch: (input, init) => {
        const to = new URL(input instanceof Request ? input.url : String(input));
        const headers = new Headers(init?.headers);
        headers.set("host", "127.0.0.1:4318");
        // What names the app on a later call, as the server keeps no session.
        headers.set("user-agent", "claude-code/2.1.0 (cli)");
        return Promise.resolve(runner.request(to.pathname + to.search, { ...init, headers }));
      },
    });
    await client.connect(transport);
    closers.push(() => client.close());
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
      const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
      return { text, isError: result.isError ?? false };
    };
    const offered = async () => (await client.listTools()).tools.some((tool) => tool.name === "approve_task");
    return { client, call, offered };
  };
  /** The owner's switch, as their browser sets it; done once the machine has heard. */
  const letPassOn = async (on: boolean) => {
    const res = await owner.request(`/api/fleet/${machine.id}/pass-on-yes`, {
      method: "PUT",
      json: { passesOnYes: on },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ passesOnYes: on });
    await expect.poll(() => runner.services.workingCopies.passesOnYes()).toBe(on);
  };
  const agent = await connect();
  const make = async (title: string, over: Record<string, unknown> = {}) => {
    const made = await agent.call("create_task", { repository, title, phases, ...over });
    expect(made.isError).toBe(false);
  };
  const task = (ref: string) => board.services.tasks.summary(board.services.tasks.resolveId(ref));
  const told = () => board.services.notifications.list({ kind: "yes_passed_on" }).items;
  return { ...pair, owner, connect, letPassOn, agent, make, task, told };
}

/** The version get_task shows an agent that may pass on a yes. */
const versionIn = (text: string): string => /approve_task\(version: "([^"]+)"\)/.exec(text)?.[1] ?? "none";

describe("a yes passed on by an agent on a machine", () => {
  it("is off until the owner switches it on: no tool, and the agent points at the list on the board", async () => {
    const s = await setup();
    expect(await s.agent.offered()).toBe(false);
    expect(s.agent.client.getInstructions()).not.toContain("pass on their yes");
    await s.make("Work", { sail: "on" });
    const read = await s.agent.call("get_task", { task: "#1" });
    expect(read.text).toContain('"Start these tasks?"');
    expect(read.text).not.toContain("approve_task(version");
    // An agent that says it anyway is refused by Cortex, which asks the credential.
    const caller = createMachineToolCaller(s.board.app, s.board);
    const args = { task: "#1", version: s.task("#1").gate!.version! };
    const forced = await caller({ name: "approve_task", arguments: args, offersApproval: true }, s.machine.id);
    expect(forced).toMatchObject({ isError: true });
    expect(forced.text).toMatch(/^NEEDS_APPROVAL: Agents on engine can't pass on the user's yes/);
    expect(s.task("#1").gate).toMatchObject({ needed: true, approval: null });
    expect(s.told()).toEqual([]);
  });

  it("approves once it is on, and says in the Logbook and a notification who passed it on", async () => {
    const s = await setup();
    await s.letPassOn(true);
    const agent = await s.connect();
    expect(await agent.offered()).toBe(true);
    expect(agent.client.getInstructions()).toContain("lets agents on this machine pass on their yes");
    await s.make("Work", { sail: "on", autoMerge: "on" });
    const read = await agent.call("get_task", { task: "#1" });
    expect(read.text).toContain("its pull request may merge without them (it never checks with them)");
    const approved = await agent.call("approve_task", { task: "#1", version: versionIn(read.text) });
    expect(approved.text).toContain(
      '#1 "Work" is approved with the user\'s yes, passed on by Claude Code on engine. It came from an agent on engine.',
    );
    expect(approved.text).not.toContain("isn't flagged");
    expect(s.task("#1").gate).toMatchObject({
      needed: false,
      approval: { how: "passed_on", agent: "Claude Code", by: { kind: "runner", name: "engine" } },
    });
    const id = s.task("#1").id;
    expect(s.board.services.tasks.detail(id).events.find((e) => e.type === "approved")).toMatchObject({
      actor: "claude-code on engine",
      payload: { how: "passed_on", agent: "Claude Code", machine: "engine" },
    });
    expect((await agent.call("get_task", { task: "#1" })).text).toContain(
      "the user approved it with their yes, passed on by Claude Code on engine",
    );
    expect(s.told()).toMatchObject([
      {
        taskId: id,
        title: "#1 approved with your yes",
        body:
          "Passed on by Claude Code on engine. If you didn't say so, turn Sail off for it. If it starts first, also move it " +
          "back to Backlog and stop its thread or session. #1 Work",
      },
    ]);
  });

  it("is told which tasks merge into their epic's branch with no flag, and what to do without the tool", async () => {
    const s = await setup();
    await s.letPassOn(true);
    const agent = await s.connect();
    await s.make("Work");
    const read = async () => (await agent.call("get_task", { task: "#1" })).text;
    expect(await read()).not.toContain("may merge");
    expect(await read()).toContain("they reconnect you to the board");
    expect((await agent.call("create_epic", { repository, title: "Checkout", tasks: ["#1"] })).isError).toBe(false);
    s.board.services.tasks.setDelivery(s.task("#2").id, "integration", "epic/2-checkout", "user");
    expect(await read()).toContain("its pull request may merge into its epic's branch without them");
  });

  it("answers for each of several tasks: one that changed is refused, the rest go through, with one notification", async () => {
    const s = await setup();
    await s.letPassOn(true);
    const agent = await s.connect();
    for (const title of ["One", "Two", "Three"]) await s.make(title, { sail: "on" });
    const tasks = ["#1", "#2", "#3"].map((task) => ({ task, version: s.task(task).gate!.version! }));
    await agent.call("update_task", { task: "#2", description: "And more" });
    const done = await agent.call("approve_task", { tasks: [...tasks, { task: "#99", version: "x" }] });
    expect(done.isError).toBe(false);
    expect(done.text).toContain("2 of 4 tasks are approved.");
    expect(done.text).toMatch(/- #2 is NOT approved\. CONFLICT: .*changed since/);
    expect(done.text).toContain("- #99 is NOT approved. NOT_FOUND");
    expect(["#1", "#2", "#3"].map((ref) => s.task(ref).gate!.needed)).toEqual([false, true, false]);
    expect(s.told()).toMatchObject([
      {
        taskId: null,
        title: "2 tasks approved with your yes",
        body: expect.stringContaining("#1 One, #3 Three"),
        tasks: [
          { id: s.task("#1").id, label: "#1", title: "One" },
          { id: s.task("#3").id, label: "#3", title: "Three" },
        ],
      },
    ]);

    // Said again, nothing is new, so nobody is told of it again; none approved is an error.
    const again = await agent.call("approve_task", { tasks: [tasks[0], tasks[2]] });
    expect(again.text).toContain('#1 "One" was already approved');
    expect((await agent.call("approve_task", { tasks: [tasks[1], { task: "#99", version: "x" }] })).isError).toBe(true);
    expect(s.told()).toHaveLength(1);
    expect((await agent.call("approve_task", { task: "#2" })).text).toContain("Pass either tasks");
  });

  it("refuses the one of several that was allowed to merge by itself after it was read", async () => {
    const s = await setup();
    await s.letPassOn(true);
    const agent = await s.connect();
    for (const title of ["One", "Two"]) await s.make(title);
    const read = async (task: string) => versionIn((await agent.call("get_task", { task })).text);
    const tasks = [
      { task: "#1", version: await read("#1") },
      { task: "#2", version: await read("#2") },
    ];
    // Sail's flag is no part of what is approved.
    await s.agent.call("update_task", { task: "#1", sail: "on" });
    await s.agent.call("update_task", { task: "#2", checkWithUser: "never" });
    const done = await agent.call("approve_task", { tasks });
    expect(done.text).toContain("1 of 2 tasks is approved.");
    expect(done.text).toMatch(/- #2 is NOT approved\. CONFLICT: .*changed since/);
    expect(["#1", "#2"].map((ref) => s.task(ref).gate!.needed)).toEqual([false, true]);
    const again = await agent.call("approve_task", { task: "#2", version: await read("#2") });
    expect(again.isError).toBe(false);
  });

  it("refuses a yes to a task that was set to Mockup first, or back, after it was read", async () => {
    const s = await setup();
    await s.letPassOn(true);
    const agent = await s.connect();
    await s.make("One");
    const read = async () => versionIn((await agent.call("get_task", { task: "#1" })).text);
    const before = await read();
    await s.agent.call("update_task", { task: "#1", checkWithUser: "mockup_first" });
    const mockup = await read();
    expect(mockup).not.toBe(before);
    expect((await agent.call("approve_task", { task: "#1", version: before })).text).toContain("CONFLICT");
    await s.agent.call("update_task", { task: "#1", checkWithUser: "before_merge" });
    // Nobody having chosen and the user having chosen the default come to the same.
    expect(await read()).toBe(before);
    expect((await agent.call("approve_task", { task: "#1", version: mockup })).text).toContain("CONFLICT");
    expect((await agent.call("approve_task", { task: "#1", version: before })).isError).toBe(false);
  });

  it("keeps an approval when auto-merge is turned on after it, as the tool says, and cancels it for another text", async () => {
    const s = await setup();
    await s.letPassOn(true);
    const agent = await s.connect();
    const { description } = (await agent.client.listTools()).tools.find((tool) => tool.name === "approve_task")!;
    expect(description).toContain("Setting checkWithUser to never afterwards doesn't: the approval stays");
    await s.make("Work");
    expect(s.task("#1").status).toBe("planned");
    const { version } = s.task("#1").gate!;
    expect((await agent.call("approve_task", { task: "#1", version })).isError).toBe(false);
    await agent.call("update_task", { task: "#1", autoMerge: "on" });
    expect(s.task("#1")).toMatchObject({ autoMerge: true, gate: { needed: false, approval: { how: "passed_on" } } });
    await agent.call("update_task", { task: "#1", description: "And more" });
    expect(s.task("#1").gate).toMatchObject({ needed: true, approval: null });
  });

  it("says nothing of Sail's flag to the agent for a task already in Review, and tells the owner to take it back to Backlog", async () => {
    const s = await setup();
    await s.letPassOn(true);
    s.board.services.machineTrust.set(s.machine.id, "trusted");
    const agent = await s.connect();
    await s.make("Work", { autoMerge: "on" });
    s.board.services.tasks.move(s.task("#1").id, { status: "review" }, "user");
    const approved = await agent.call("approve_task", { task: "#1", version: s.task("#1").gate!.version! });
    expect(approved.isError).toBe(false);
    expect(approved.text).not.toContain("isn't flagged for Sail");
    expect(s.told()[0]!.body).toContain("move it back to Backlog so Sail leaves its pull request alone");
  });

  it("goes with the task to a runner from before it, which would refuse a way of approving it doesn't know", async () => {
    const s = await setup();
    await s.letPassOn(true);
    const agent = await s.connect();
    await s.make("Work");
    const version = s.task("#1").gate!.version!;
    expect((await agent.call("approve_task", { task: "#1", version })).isError).toBe(false);
    // The schema of a runner from before `passed_on`, which reads every carried start, stop and hand-over with it.
    const OldHow = z.enum(["own", "start", "spoken", "before_gate", "moved", "trusted", "sail", "planned"]);
    const OldApproval = TaskApproval.omit({ agent: true }).extend({ how: OldHow });
    const OldGate = TaskGate.extend({ approval: OldApproval.nullable() });
    const OldCarried = CarriedTask.extend({ task: TaskSummary.extend({ gate: OldGate.nullable().optional() }) });
    expect(OldCarried.shape.task.safeParse(s.task("#1")).success).toBe(false);
    const sent = JSON.parse(
      JSON.stringify(await s.board.integrations.remoteWork.carried(s.task("#1").id, s.machine.id)),
    );
    const { task } = OldCarried.parse(sent);
    expect(task.gate).toMatchObject({ needed: false, approval: { how: "spoken", by: { name: "engine" } } });
    expect(isUnapproved(task)).toBe(false);
    expect(s.task("#1").gate!.approval!.how).toBe("passed_on");
  });

  it("is refused from the moment the switch goes off, and keeps what was approved", async () => {
    const s = await setup();
    await s.letPassOn(true);
    const agent = await s.connect();
    await s.make("One");
    await s.make("Two");
    const say = (task: string) => ({ task, version: s.task(task).gate!.version! });
    expect((await agent.call("approve_task", say("#1"))).isError).toBe(false);
    // Off on Cortex, before the machine has heard: it still lists the tool.
    s.board.services.machineTrust.setPassesOnYes(s.machine.id, false);
    const refused = await agent.call("approve_task", say("#2"));
    expect(refused.text).toMatch(/^NEEDS_APPROVAL: Agents on engine can't pass on the user's yes/);
    expect((await agent.call("get_task", { task: "#2" })).text).not.toContain("approve_task(version");
    expect(s.task("#2").gate!.needed).toBe(true);
    await s.board.integrations.remoteWork.syncSettings(s.machine.id);
    expect(await (await s.connect()).offered()).toBe(false);
    expect(s.task("#1").gate).toMatchObject({ needed: false, approval: { how: "passed_on" } });
  });

  it("gives a Trusted machine's task the go it waits for, and the agent may then plan it in", async () => {
    const s = await setup();
    await s.letPassOn(true);
    s.board.services.machineTrust.set(s.machine.id, "trusted");
    const agent = await s.connect();
    // Told of this order, as the usual one, moving before approving, is refused here.
    expect(agent.client.getInstructions()).toContain("goes the other way round");
    await s.make("Work");
    expect(s.task("#1")).toMatchObject({ status: "backlog", gate: { needed: false, approval: { how: "trusted" } } });
    expect((await agent.call("move_task", { task: "#1", status: "planned" })).isError).toBe(true);
    const read = await agent.call("get_task", { task: "#1" });
    expect(read.text).toContain("It still waits for the user's go.");
    const approved = await agent.call("approve_task", { task: "#1", version: versionIn(read.text) });
    expect(approved.text).toContain("It is still in Backlog: move it to Planned");
    expect((await agent.call("move_task", { task: "#1", status: "planned" })).isError).toBe(false);
    expect(s.task("#1")).toMatchObject({ status: "planned", gate: { approval: { how: "passed_on" } } });
    // The yes is the owner's, not the machine's trust: it stays when that goes.
    s.board.services.machineTrust.set(s.machine.id, "ask");
    s.board.services.approvals.trustWithdrawn(s.machine.routes[0]!.deviceId, "ask", "lowered");
    expect(s.task("#1").gate!.approval).toMatchObject({ how: "passed_on" });
  });

  it("isn't offered to a run Sail starts without a thread, nor worded for an older runner's agents", async () => {
    const s = await setup();
    await s.letPassOn(true);
    const run = await s.connect(forRun(boardMcpUrl({ port: 4318 })));
    expect(await run.offered()).toBe(false);
    expect(run.client.getInstructions()).not.toContain("pass on their yes");
    await s.make("Work");
    expect((await run.call("get_task", { task: "#1" })).text).not.toContain("approve_task(version");
    // A runner from before the switch says nothing of the tool.
    const caller = createMachineToolCaller(s.board.app, s.board);
    const old = await caller({ name: "get_task", arguments: { task: "#1" } }, s.machine.id);
    expect(old.text).toContain("there is no tool for you to do it");
    const args = { task: "#1", version: s.task("#1").gate!.version! };
    expect((await caller({ name: "approve_task", arguments: args }, s.machine.id)).isError).toBe(true);
    expect(s.task("#1").gate!.needed).toBe(true);
  });

  it("is only the owner's to switch, and is off again on a new credential", async () => {
    const s = await setup();
    const path = `/api/fleet/${s.machine.id}/pass-on-yes`;
    const put = { method: "PUT", json: { passesOnYes: true } };
    // An agent's credential, and the machine's own.
    const { token } = s.board.services.devices.add({ kind: "client", name: "laptop" });
    const { token: runners } = s.board.services.devices.add({ kind: "runner", name: "other" });
    for (const credential of [token, runners]) {
      const headers = { authorization: `Bearer ${credential}`, "content-type": "application/json" };
      const res = await s.board.app.request(`http://127.0.0.1:4317${path}`, {
        method: "PUT",
        headers: { ...headers, host: "127.0.0.1:4317" },
        body: JSON.stringify(put.json),
      });
      expect(res.status).toBe(403);
    }
    const passes = () => s.board.services.machineTrust.passesOnYes(s.board.services.fleet.get(s.machine.id));
    expect(passes()).toBe(false);
    await s.letPassOn(true);
    expect(passes()).toBe(true);
    const { device } = s.board.services.devices.add({ kind: "runner", name: "engine" });
    s.board.services.fleet.update(s.machine.id, { routes: [{ kind: "socket", deviceId: device.id }] });
    expect(passes()).toBe(false);
  });
});
