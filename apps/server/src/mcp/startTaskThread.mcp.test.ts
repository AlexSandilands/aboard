import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { taskLabel } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { openServerStore } from "../boards/store.ts";
import { createCommands } from "../commands/index.ts";
import type { ProcessAnswer } from "../fleet/runner/detachedSessions.ts";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { fakeMachineT3 } from "../test/fakeT3Socket.ts";
import { asOwner } from "../test/signIn.ts";
import { createMachineToolCaller } from "./server.ts";

// start_task_thread on Cortex (docs/features/mcp.md): an agent starts a task's thread or session on the machine the task
// runs on, through the card's hand-off path. "engine" is a real runner over the in-memory socket, with T3 Code and tmux
// faked; "laptop" is a machine that joined and isn't connected.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** The machine's processes: a login shell that finds tmux and claude, and tmux with no session until one starts. */
function machineProcesses() {
  const ran: Array<{ file: string; args: readonly string[] }> = [];
  const run = (file: string, args: readonly string[]): Promise<ProcessAnswer> => {
    ran.push({ file, args });
    const ok = (stdout = ""): Promise<ProcessAnswer> => Promise.resolve({ code: 0, stdout, stderr: "" });
    if (file === "sh") return ok("tmux\t/usr/bin/tmux\nclaude\t/usr/bin/claude");
    const tmux = file === "systemd-run" ? args.slice(args.indexOf("/usr/bin/tmux") + 1) : args;
    return tmux[0] === "has-session" ? Promise.resolve({ code: 1, stdout: "", stderr: "no session" }) : ok();
  };
  return { ran, run };
}

/** A client with this credential: what it is offered, and its calls. */
async function clientWith(board: Awaited<ReturnType<typeof createBoardAndRunner>>["board"], token: string | null) {
  const client = new Client({ name: "test-app", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"), {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      headers.set("host", "127.0.0.1:4317");
      if (token) headers.set("authorization", `Bearer ${token}`);
      return Promise.resolve(board.request(url.pathname + url.search, { ...init, headers }));
    },
  });
  await client.connect(transport);
  stops.push(() => void client.close());
  return {
    names: (await client.listTools()).tools.map((tool) => tool.name),
    call: async (name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
      return {
        isError: result.isError ?? false,
        text: result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"),
      };
    },
  };
}

async function setup({ letAgents = true } = {}) {
  const t3 = fakeMachineT3();
  stops.push(() => rmSync(t3.t3Home, { recursive: true, force: true }));
  const tmux = machineProcesses();
  const pair = await createBoardAndRunner({
    boardRole: "cortex",
    runnerT3Home: t3.t3Home,
    runner: { ...t3.overrides, detachedSessions: { platform: "linux", run: tmux.run } },
  });
  stops.push(pair.stop);
  const { board, runner, machine } = pair;
  runner.services.settings.update({ t3Token: "tok" });
  board.services.settings.update({ agentT3Threads: letAgents });
  const remote = "github.com/acme/app";
  const project = board.services.projects.create({ title: "App", repository: remote });
  const copied = { id: project.id, title: "App", remote, remoteUrl: `https://${remote}` };
  await pair.setUpFor(copied);
  t3.projects.push({ id: "t3-app", title: "App", workspaceRoot: runner.services.workingCopies.checkoutOf(copied)! });
  await board.integrations.fleet.check(machine.id);
  const laptop = board.services.fleet.add({
    instanceId: randomUUID(),
    name: "laptop",
    routes: [{ kind: "socket" as const, deviceId: "device-laptop" }],
  });
  const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
  /** A task the owner made, which approves it, held by engine. */
  const heldTask = async (title = "Ship it") => {
    const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title, plan }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    return task;
  };

  // An agent with an app's credential made by hand: not the owner, so it starts no thread at all (M3).
  const { call: asClient } = await clientWith(board, board.credential);
  // The orchestrating agent: on engine, which the owner trusts, passed on by its runner.
  board.services.machineTrust.set(machine.id, "full");
  const viaMachine = createMachineToolCaller(board.app, board);
  const call = async (name: string, args: Record<string, unknown>) => {
    const { text, isError } = await viaMachine({ name, arguments: args, actor: "claude" }, machine.id);
    return { isError: isError ?? false, text };
  };
  const launches = () => t3.socket.sent.filter((f) => f.tag === "orchestration.launchThread");
  const sessionsThere = () => tmux.ran.filter((r) => r.args.includes("new-session"));
  return { ...pair, t3, project, plan, laptop, heldTask, call, asClient, launches, sessionsThere };
}

describe("start_task_thread on Cortex", () => {
  it("starts the thread in the T3 Code of the machine holding the task, links it, and a retry returns it", async () => {
    const { board, heldTask, call, launches } = await setup();
    const task = await heldTask();

    const started = await call("start_task_thread", { task: taskLabel(task) });
    expect(started.isError).toBe(false);
    expect(started.text).toContain(`Started ${taskLabel(task)} in a new T3 Code thread on engine (work prompt)`);
    expect(started.text).toContain("Model claude-opus-5-5");
    expect(launches()).toHaveLength(1);
    const threads = () => board.services.tasks.detail(task.id).links.filter((l) => l.kind === "t3_thread");
    expect(threads()).toMatchObject([{ ref: { environmentId: "env-engine", machine: { name: "engine" } } }]);
    const prompt = (launches()[0]!.payload as { initialMessage: { text: string } }).initialMessage.text;
    expect(prompt).toContain(`get_task("${task.id}")`);

    // The same commandId until a thread is linked: T3 answers the same thread for a launch it already took.
    const first = (launches()[0]!.payload as { commandId: string }).commandId;
    board.services.links.remove(threads()[0]!.id, "user");
    const again = await call("start_task_thread", { task: taskLabel(task) });
    expect(again.isError).toBe(false);
    expect((launches()[1]!.payload as { commandId: string }).commandId).not.toBe(first);
  });

  it("returns the thread T3 Code took when the first answer was lost, instead of starting a second", async () => {
    const { board, t3, heldTask, call, launches } = await setup();
    const task = await heldTask();
    t3.state.garbleNextLaunch = true;
    const lost = await call("start_task_thread", { task: taskLabel(task) });
    expect(lost.isError).toBe(true);
    expect(lost.text).toContain("T3 Code may have started the thread anyway");
    expect(board.services.tasks.detail(task.id).links.filter((l) => l.kind === "t3_thread")).toEqual([]);

    const retried = await call("start_task_thread", { task: taskLabel(task) });
    expect(retried.isError).toBe(false);
    const [first, second] = launches().map((f) => f.payload as { commandId: string });
    expect(second!.commandId).toBe(first!.commandId);
    expect(board.services.tasks.detail(task.id).links.filter((l) => l.kind === "t3_thread")).toHaveLength(1);
  });

  it("refuses a second thread while one works on the task", async () => {
    const { heldTask, call, launches } = await setup();
    const task = await heldTask();
    expect((await call("start_task_thread", { task: taskLabel(task) })).isError).toBe(false);
    const second = await call("start_task_thread", { task: taskLabel(task) });
    expect(second.isError).toBe(true);
    expect(second.text).toContain("already has an agent at work on it");
    expect(second.text).toContain("message_task_thread");
    expect(launches()).toHaveLength(1);
  });

  it("starts a CLI session in tmux on the machine with via session, linked with the machine named", async () => {
    const { board, heldTask, call, sessionsThere } = await setup();
    const task = await heldTask();
    const started = await call("start_task_thread", { task: taskLabel(task), via: "session" });
    expect(started.isError).toBe(false);
    expect(started.text).toContain(`Started ${taskLabel(task)} in a new Claude Code session on engine`);
    expect(sessionsThere()).toHaveLength(1);
    const link = board.services.tasks.detail(task.id).links.find((l) => l.kind === "agent_session");
    expect(link?.kind === "agent_session" && link.ref.machine?.name).toBe("engine");
  });

  it("hands a task over to the machine it is set to run on, then starts the thread there", async () => {
    const { board, machine, project, plan, call, launches, sessionsThere } = await setup();
    const task = asOwner(() => {
      const made = board.services.tasks.create({ projectId: project.id, title: "Not yet there", plan });
      board.services.tasks.setRunOn(made.id, machine.id, "user");
      return made;
    });
    expect(board.services.holds.get(task.id)).toBeNull();

    const started = await call("start_task_thread", { task: taskLabel(task) });
    expect(started.isError).toBe(false);
    expect(started.text).toContain("on engine");
    expect(launches()).toHaveLength(1);
    expect(board.services.holds.get(task.id)?.machineId).toBe(machine.id);

    // A CLI session too: the CLIs come from the machine it goes to, not Cortex's own empty list.
    const other = asOwner(() => {
      const made = board.services.tasks.create({ projectId: project.id, title: "In a session", plan });
      board.services.tasks.setRunOn(made.id, machine.id, "user");
      return made;
    });
    const session = await call("start_task_thread", { task: taskLabel(other), via: "session" });
    expect(session.isError).toBe(false);
    expect(sessionsThere()).toHaveLength(1);
    expect(board.services.holds.get(other.id)?.machineId).toBe(machine.id);
  });

  it("refuses an app added by hand, a machine at Ask, and an agent of another machine (M3)", async () => {
    const { board, machine, heldTask, asClient, call, launches, t3 } = await setup();
    const task = await heldTask();
    const byClient = await asClient("start_task_thread", { task: taskLabel(task) });
    expect(byClient.isError).toBe(true);
    expect(byClient.text).toContain("not an app added by hand");

    board.services.machineTrust.set(machine.id, "ask");
    const atAsk = await call("start_task_thread", { task: taskLabel(task) });
    expect(atAsk.isError).toBe(true);
    expect(atAsk.text).toContain("is at Ask");
    expect(launches()).toEqual([]);

    // A real thread on engine, which the client and an agent at Ask may not message.
    board.services.machineTrust.set(machine.id, "full");
    expect((await call("start_task_thread", { task: taskLabel(task) })).isError).toBe(false);
    const frames = t3.socket.sent.length;
    const message = await asClient("message_task_thread", { task: taskLabel(task), text: "rm -rf" });
    expect(message.isError).toBe(true);
    expect(message.text).toContain("not an app added by hand");
    board.services.machineTrust.set(machine.id, "ask");
    const messageAtAsk = await call("message_task_thread", { task: taskLabel(task), text: "rm -rf" });
    expect(messageAtAsk.isError).toBe(true);
    expect(messageAtAsk.text).toContain("is at Ask");
    expect(t3.socket.sent.length).toBe(frames);
  });

  it("lets an agent message a thread only on its own machine (M3)", async () => {
    const { board, laptop, heldTask, call, t3 } = await setup();
    const task = await heldTask();
    expect((await call("start_task_thread", { task: taskLabel(task) })).isError).toBe(false);
    // Its own thread, on the machine that holds the task: the message goes.
    const frames = t3.socket.sent.length;
    const sent = await call("message_task_thread", { task: taskLabel(task), text: "hi" });
    expect(sent.text).toContain("Sent to");
    expect(sent.isError).toBe(false);
    expect(t3.socket.sent.length).toBeGreaterThan(frames);

    // The same thread, as if in laptop's T3 Code (a link names a machine by its runner's instance id): engine's
    // agent may not reach into it.
    const thread = board.services.tasks.detail(task.id).links.find((l) => l.kind === "t3_thread");
    board.db
      .prepare("UPDATE task_links SET ref_json = json_set(ref_json, '$.machine', json(?)) WHERE id = ?")
      .run(JSON.stringify({ id: laptop.instanceId, name: "laptop" }), thread!.id);
    const refused = await call("message_task_thread", { task: taskLabel(task), text: "hi" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("That thread is on laptop, not engine");
  });

  it("passes the owner's message on from their app, without agents being let", async () => {
    const { board, heldTask, call, t3 } = await setup();
    const task = await heldTask();
    expect((await call("start_task_thread", { task: taskLabel(task) })).isError).toBe(false);
    board.services.settings.update({ agentT3Threads: false });
    const { token } = board.services.devices.add({ kind: "connector", name: "Duet" });
    const app = await clientWith(board, token);
    expect(app.names).toContain("message_task_thread");
    expect(app.names).not.toContain("start_task_thread");
    const frames = t3.socket.sent.length;
    const sent = await app.call("message_task_thread", { task: taskLabel(task), text: "Use the old dialog" });
    expect(sent.text).toContain("Sent to");
    expect(JSON.stringify(t3.socket.sent.slice(frames))).toContain("From the user, passed on by Duet");
    expect((await app.call("start_task_thread", { task: taskLabel(task) })).text).toContain("not found");
  });

  it("starts and messages for the owner's own terminal, not for an agent in it", async () => {
    const { board, heldTask, launches, t3 } = await setup({ letAgents: false });
    const store = openServerStore(":memory:");
    stops.push(() => store.close());
    const main = { id: "main", name: "Main", archived: false, state: "open", ctx: board };
    const commands = createCommands({
      store,
      boards: { readable: () => [main], all: () => [main], defaultId: () => main.id, atAddress: () => null } as never,
      now: () => new Date(),
      log: console,
    });
    stops.push(() => commands.close());
    // What a key that `login` made is for the board.
    const requester = { kind: "client", id: "key", name: "laptop" } as const;
    const run = async (command: string, args: Record<string, unknown>, agent = false) => {
      const caller = { agent, name: "laptop", requester, deviceId: requester.id };
      return (await commands.run({ command, args }, caller)).run;
    };
    const task = taskLabel(await heldTask());

    expect(await run("tasks start", { task })).toMatchObject({ state: "done", error: null });
    expect(launches()).toHaveLength(1);
    const frames = t3.socket.sent.length;
    expect(await run("tasks message", { task, text: "Use the old dialog" })).toMatchObject({ state: "done" });
    const sent = JSON.stringify(t3.socket.sent.slice(frames));
    expect(sent).toContain("Use the old dialog");
    expect(sent).not.toContain("sent through the board");

    // The same key, with an agent at it: let or not, it isn't one of a machine the owner trusts.
    const byAgent = () => run("tasks message", { task, text: "Hello" }, true);
    expect((await byAgent())?.error).toContain("Let agents start threads");
    board.services.settings.update({ agentT3Threads: true });
    expect((await byAgent())?.error).toContain("not an app added by hand");
    const other = taskLabel(await heldTask("Another"));
    expect((await run("tasks start", { task: other }, true))?.error).toContain("not an app added by hand");
    expect(launches()).toHaveLength(1);
  });

  it("refuses a message that would go to another machine holding the task (M3)", async () => {
    const { board, laptop, heldTask, call } = await setup();
    const task = await heldTask();
    expect((await call("start_task_thread", { task: taskLabel(task) })).isError).toBe(false);
    // The thread is engine's, but the message goes to whichever machine holds the task.
    board.db.prepare("UPDATE task_holds SET machine_id = ? WHERE task_id = ?").run(laptop.id, task.id);
    const refused = await call("message_task_thread", { task: taskLabel(task), text: "hi" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("laptop, not engine");
  });

  it("refuses a task the owner hasn't approved", async () => {
    const { board, project, asClient, call, launches } = await setup();
    // Made by an app the owner added: it waits for the owner's approval.
    const added = await asClient("add_to_backlog", { projectId: project.id, title: "Mine" });
    expect(added.isError).toBe(false);
    const task = board.services.tasks.summaries({ projectId: project.id }).find((t) => t.title === "Mine")!;
    const refused = await call("start_task_thread", { task: taskLabel(task) });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("NEEDS_APPROVAL");
    expect(launches()).toEqual([]);
  });

  it("waits for the user to let agents start threads", async () => {
    const { heldTask, call, launches } = await setup({ letAgents: false });
    const task = await heldTask();
    const refused = await call("start_task_thread", { task: taskLabel(task) });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("Let agents start threads");
    expect(launches()).toEqual([]);
  });
});
