import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import type { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";
import { RUN_TOOLS_PATH } from "./runTools.ts";

// An agent on a machine that holds tasks for a board: the same tools, on 127.0.0.1, against the runner's app.

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function connect(h: ReturnType<typeof createTestHarness>, runToken?: string) {
  const client = new Client({ name: "claude-code", version: "1.0.0" });
  const path = runToken ? RUN_TOOLS_PATH : "/mcp";
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:4318${path}`), {
    ...(runToken ? { requestInit: { headers: { authorization: `Bearer ${runToken}` } } } : {}),
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      headers.set("host", "127.0.0.1:4318");
      return Promise.resolve(h.app.request(url.pathname + url.search, { ...init, headers }));
    },
  });
  await client.connect(transport);
  closers.push(() => client.close());
  return client;
}

const text = (result: Awaited<ReturnType<Client["callTool"]>>): string =>
  (result as CallToolResult).content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

async function setup() {
  const pair = await createBoardAndRunner({ remotes: { "/work/app": "git@github.com:acme/app.git" } });
  closers.push(pair.stop);
  const { board, machine } = pair;
  const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
  const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
  const held = board.services.tasks.create({ projectId: project.id, title: "Held here", plan });
  const other = board.services.tasks.create({ projectId: project.id, title: "Stays on the board", plan });
  // The user chose the project's folder on the machine; nothing of the task goes there (ADR 0042).
  await pair.setUpFor((await board.integrations.remoteWork.carried(held.id, machine.id)).project);
  await board.integrations.fleet.check(machine.id);
  await board.integrations.fleetSync.handOver(held.id, machine.id, "user");
  // The board's first read of the log: the machine now knows its board is there.
  await pair.sync();
  const agent = await connect(pair.runner);
  /** A call that needs the board: the board's next round carries it there and the answer back. */
  const withBoard = async (call: Promise<Awaited<ReturnType<Client["callTool"]>>>) => {
    const state = { settled: false };
    const result = call.finally(() => (state.settled = true));
    while (!state.settled) {
      await pair.sync();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return result;
  };
  /** Long enough without a poll that the machine takes its board for gone. */
  const boardAway = () => {
    pair.clock.now = new Date(pair.clock.now.getTime() + 60_000);
  };
  return { ...pair, project, held, other, agent, withBoard, boardAway };
}

describe("the tools on a machine", () => {
  it("pass a read of a task the machine doesn't hold on to the board", async () => {
    const { agent, other, withBoard } = await setup();
    const read = await withBoard(agent.callTool({ name: "get_task", arguments: { task: `#${other.number}` } }));
    expect(read.isError).toBeFalsy();
    expect(text(read)).toContain(`#${other.number} Stays on the board [Planned]`);
    // The board answers, and says it isn't the computer the agent runs on.
    expect(text(read)).toMatch(/\nBoard: the user's board on [^\n]+, not on this machine \(engine\)\n/);
  });

  it("say why when the board can't be reached", async () => {
    const { agent, other, boardAway } = await setup();
    boardAway();
    const read = await agent.callTool({ name: "get_task", arguments: { task: `#${other.number}` } });
    expect(read.isError).toBe(true);
    expect(text(read)).toBe(
      `CONFLICT: #${other.number} isn't held by engine, and the board can't be reached from it right now, so it ` +
        "can't be read here. Try again once the board is back.",
    );
  });

  it("list the whole board while it is reachable, and say it can't be reached when it isn't", async () => {
    const { runner, project, agent, withBoard, boardAway } = await setup();
    // The folder the user chose for the project on the machine names it there.
    const workspacePath = runner.services.workingCopies.checkouts().find((c) => c.boardId === project.id)!.checkout!;
    const all = await withBoard(agent.callTool({ name: "list_tasks", arguments: { workspacePath } }));
    expect(text(all)).toContain("Stays on the board");
    expect(text(all)).toContain("Held here");

    boardAway();
    const here = await agent.callTool({ name: "list_tasks", arguments: { workspacePath } });
    expect(text(here)).toContain("the board can't be reached from it right now");
    expect(text(here)).not.toContain("Stays on the board");
  });

  it("refuse to change a task the machine doesn't hold", async () => {
    const { board, agent, other } = await setup();
    const moved = await agent.callTool({
      name: "move_task",
      arguments: { task: `#${other.number}`, status: "in_progress" },
    });
    expect(moved.isError).toBe(true);
    expect(text(moved)).toContain(`#${other.number} isn't held by engine, so it can't be changed here`);
    expect(text(moved)).toContain("they pick engine under Run on in the task's panel on the board");
    expect(board.services.tasks.summary(other.id).status).toBe("planned");
  });

  it("refuse what only the board does", async () => {
    const { agent, held } = await setup();
    const epic = await agent.callTool({ name: "create_epic", arguments: { title: "Big", workspacePath: "/work/x" } });
    expect(text(epic)).toContain("create_epic works on the user's board, not on engine");
    const merge = await agent.callTool({ name: "merge_task_pr", arguments: { task: `#${held.number}` } });
    expect(merge.isError).toBe(true);
  });
});

describe("a run's board tools on a machine", () => {
  it("refuse board-only tools, and changes to the board's tasks, as /mcp does there", async () => {
    const { board, runner, project, held, other } = await setup();
    // The machine's project, which a standby's slice is bound to.
    const local = runner.services.workingCopies.boardProjects().find((p) => p.boardId === project.id)!.project.id;
    const { token } = runner.integrations.runTools.tokens.mint(
      "standby-run",
      {
        board: {
          tools: ["get_task", "add_note", "message_task_thread", "retry_sail_run"],
          projectId: local,
          actor: "orchestrate",
        },
      },
      60_000,
    );
    const agent = await connect(runner, token);
    const thread = await agent.callTool({
      name: "message_task_thread",
      arguments: { task: `#${held.number}`, text: "go on" },
    });
    expect(thread.isError).toBe(true);
    expect(text(thread)).toContain("message_task_thread works on the user's board, not on engine");
    const retry = await agent.callTool({ name: "retry_sail_run", arguments: { task: `#${held.number}` } });
    expect(text(retry)).toContain("retry_sail_run works on the user's board");
    // The machine keeps no copy of a task (ADR 0042), so neither task can be changed from here, the one it runs too.
    for (const task of [other, held]) {
      const noted = await agent.callTool({ name: "add_note", arguments: { task: `#${task.number}`, text: "x" } });
      expect(noted.isError).toBe(true);
      expect(text(noted)).toContain(`#${task.number} isn't held by engine, so it can't be changed here`);
      expect(board.services.tasks.detail(task.id).lastNote).toBeNull();
    }
  });
});

describe("a session on a machine linking itself", () => {
  const CODEX_A = "1c2d3e4f-2a43-4c55-9d3a-6f2c1e7d8a90";
  const CODEX_B = "2d3e4f5a-2a43-4c55-9d3a-6f2c1e7d8a91";

  /** A machine of a Cortex, whose agents' calls all go there (ADR 0042), with a task of a project set up on it. */
  async function onCortex() {
    const pair = await createBoardAndRunner({ boardRole: "cortex" });
    closers.push(pair.stop);
    const { board, machine } = pair;
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    const task = asOwner(() =>
      board.services.tasks.create({
        projectId: project.id,
        title: "Link me",
        plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
      }),
    );
    await pair.setUpFor({ id: project.id, title: project.title, remote, remoteUrl: `https://${remote}` });
    await board.integrations.fleet.check(machine.id);
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    const agent = await connect(pair.runner);
    return { ...pair, task, agent };
  }
  type OnCortex = Awaited<ReturnType<typeof onCortex>>;

  /** A terminal the board opened on the machine for a Codex session that will link itself; the folder it opened in. */
  async function opened(pair: OnCortex, tmux: string, launch?: string) {
    const prepared = await pair.runner.integrations.runnerHost.interactive.session({
      taskId: pair.task.id,
      harness: "codex",
      sessionId: null,
      label: `Implementing #${pair.task.number}`,
      tmux,
      ...(launch ? { launch } : {}),
      workspace: { mode: "current" },
      actor: "user",
      carried: await pair.board.integrations.remoteWork.carried(pair.task.id, pair.machine.id),
    });
    return prepared.cwd;
  }

  const link = async (pair: OnCortex, sessionId: string, cwd: string, launch?: string) => {
    const linked = await pair.agent.callTool({
      name: "link",
      arguments: {
        task: `#${pair.task.number}`,
        agentSession: { harness: "codex", sessionId, cwd, ...(launch ? { launch } : {}) },
      },
    });
    expect(text(linked)).toContain("Linked to");
  };

  /** The terminal Cortex's link of the session records: null for none, undefined for no link. */
  const tmuxOf = (pair: OnCortex, sessionId: string) => {
    const found = pair.board.services.tasks
      .detail(pair.task.id)
      .links.find((l) => l.kind === "agent_session" && l.ref.sessionId === sessionId);
    return found?.kind === "agent_session" ? (found.ref.tmux ?? null) : undefined;
  };

  it("finds its terminal by the launch token, even with another waiting in the same folder", async () => {
    const pair = await onCortex();
    const cwd = await opened(pair, "app-aaaaaaaaaaaa", "aaaaaaaaaaaaaaaaaa");
    await opened(pair, "app-bbbbbbbbbbbb", "bbbbbbbbbbbbbbbbbb");
    await link(pair, CODEX_B, cwd, "bbbbbbbbbbbbbbbbbb");
    await link(pair, CODEX_A, cwd, "aaaaaaaaaaaaaaaaaa");
    expect(tmuxOf(pair, CODEX_B)).toBe("app-bbbbbbbbbbbb");
    expect(tmuxOf(pair, CODEX_A)).toBe("app-aaaaaaaaaaaa");
  });

  it("guesses no terminal when it passes no token, even the only one waiting in its folder", async () => {
    const pair = await onCortex();
    const cwd = await opened(pair, "app-aaaaaaaaaaaa");
    await link(pair, CODEX_A, cwd);
    expect(tmuxOf(pair, CODEX_A)).toBeNull();
  });

  it("takes no terminal for a token that isn't its own, and its own one still after ten minutes", async () => {
    const pair = await onCortex();
    const cwd = await opened(pair, "app-aaaaaaaaaaaa", "aaaaaaaaaaaaaaaaaa");
    await link(pair, CODEX_B, cwd, "cccccccccccccccccc");
    expect(tmuxOf(pair, CODEX_B)).toBeNull();
    pair.clock.now = new Date(pair.clock.now.getTime() + 11 * 60_000);
    await link(pair, CODEX_A, cwd, "aaaaaaaaaaaaaaaaaa");
    expect(tmuxOf(pair, CODEX_A)).toBe("app-aaaaaaaaaaaa");
  });

  it("forgets a terminal whose session hasn't linked itself within the hour", async () => {
    const pair = await onCortex();
    const cwd = await opened(pair, "app-aaaaaaaaaaaa", "aaaaaaaaaaaaaaaaaa");
    pair.clock.now = new Date(pair.clock.now.getTime() + 61 * 60_000);
    await link(pair, CODEX_A, cwd, "aaaaaaaaaaaaaaaaaa");
    expect(tmuxOf(pair, CODEX_A)).toBeNull();
  });
});
