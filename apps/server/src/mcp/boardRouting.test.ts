import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOARDS_PATH, DEVICES_PATH, type ListedBoard } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostedRunner } from "../hostedRunner.ts";
import type { Services } from "../services/types.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { TEST_SIGN_IN } from "../test/harness.ts";
import { READ_TOOLS } from "./boardRouting.ts";

// Which board a tool call is for (docs/features/mcp.md#several-boards).

const TIMEOUT = { timeout: 60_000 };
const folders: string[] = [];

interface Listed {
  name: string;
  inputSchema: { properties?: Record<string, unknown> };
  annotations?: { readOnlyHint?: boolean };
}

async function rpc<T>(s: BoardsServer, method: string, params: unknown, at: string, headers = {}): Promise<T> {
  const res = await fetch(`${s.server.url}${at}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
  const body = (await res.json()) as { id: unknown; result: T };
  expect(body.id).toBe(7);
  return body.result;
}
/** A tool's answer; a refusal starts with "! ". */
async function tool(s: BoardsServer, name: string, args: Record<string, unknown> = {}, at = "/mcp", headers = {}) {
  const result = await rpc<{ isError?: boolean; content: Array<{ text: string }> }>(
    s,
    "tools/call",
    { name, arguments: args },
    at,
    headers,
  );
  return `${result.isError ? "! " : ""}${result.content.map((part) => part.text).join("\n")}`;
}
const tools = async (s: BoardsServer, at = "/mcp") => (await rpc<{ tools: Listed[] }>(s, "tools/list", {}, at)).tools;
const instructions = async (s: BoardsServer, at = "/mcp") =>
  (
    await rpc<{ instructions: string }>(
      s,
      "initialize",
      { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      at,
    )
  ).instructions;

const servicesOf = (s: BoardsServer, id: string): Services => s.host.readable().find((b) => b.id === id)!.ctx.services;
const folder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "routing-"));
  folders.push(dir);
  return dir;
};
const archive = (s: BoardsServer, id: string) => s.request(`${BOARDS_PATH}/${id}/archive`, { method: "POST" });

/** Main and Personal, each with a project in a folder of its own and a task #1. */
async function twoBoards() {
  const s = await boardsServer();
  const personal = await s.add("Personal");
  const [main] = (await s.list()) as [ListedBoard];
  const work = servicesOf(s, main.id);
  const home = servicesOf(s, personal.id);
  const [workDir, homeDir] = [folder(), folder()];
  const workProject = work.projects.create({ workspaceRoot: workDir, title: "Work" });
  const homeProject = home.projects.create({ workspaceRoot: homeDir, title: "Home" });
  const workTask = work.tasks.create({ projectId: workProject.id, title: "Ship it" });
  const homeTask = home.tasks.create({ projectId: homeProject.id, title: "Buy milk" });
  return { s, main, personal, work, home, workDir, homeDir, workProject, homeProject, workTask, homeTask };
}

const cleanUp = async () => {
  await stopServers();
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
};

describe("a server with one board", TIMEOUT, () => {
  afterEach(cleanUp);

  it("shows agents nothing of boards, and takes every call itself", async () => {
    const s = await boardsServer();
    const listed = await tools(s);
    expect(listed.map((t) => t.name)).not.toContain("list_boards");
    expect(listed.filter((t) => t.inputSchema.properties?.board)).toEqual([]);
    expect(await instructions(s)).not.toContain("several boards");
    const made = await tool(s, "add_to_backlog", { title: "Any", general: true });
    expect(made).toContain("#1");
    expect(made).not.toContain("Board:");
    expect(await tool(s, "get_task", { task: "#1" })).toContain("Any");
    // Its own name is right, and another one isn't quietly dropped.
    expect(await tool(s, "get_task", { task: "#1", board: "main" })).toContain("Any");
    expect(await tool(s, "get_task", { task: "#1", board: "Work" })).toMatch(/^! NOT_FOUND: There is no board "Work"/);
  });

  it("knows which of its tools only read", async () => {
    for (const given of [{}, { role: "cortex", signIn: TEST_SIGN_IN } as const]) {
      const s = await boardsServer(given);
      await s.host.create({ name: "Personal", color: 1 }, s.host.defaultId());
      const headers =
        "role" in given
          ? { authorization: `Bearer ${s.server.ctx.services.devices.add({ kind: "client", name: "t" }).token}` }
          : {};
      const { tools: listed } = await rpc<{ tools: Listed[] }>(s, "tools/list", {}, "/mcp", headers);
      expect(listed.map((t) => t.name)).toContain("list_boards");
      expect(listed.filter((t) => t.annotations?.readOnlyHint && !READ_TOOLS.has(t.name)).map((t) => t.name)).toEqual(
        [],
      );
      // Nothing is in the list by mistake: what it has beyond the annotated ones only reads, by its name.
      const reads = new Set(listed.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name));
      const others = listed.filter((t) => READ_TOOLS.has(t.name) && !reads.has(t.name)).map((t) => t.name);
      expect(others.toSorted()).toEqual(["get_editable_prompt", "list_editable_prompts"]);
    }
  });
});

describe("a server with several boards", TIMEOUT, () => {
  afterEach(cleanUp);

  it("finds the board from the folder, the project or the task, and says which it was", async () => {
    const t = await twoBoards();
    const { s } = t;
    const made = await tool(s, "add_to_backlog", { title: "Eggs", workspacePath: t.homeDir });
    expect(made).toContain("Eggs");
    expect(made).toMatch(/\n\nBoard: Personal$/);
    expect(t.home.tasks.summaries().map((task) => task.title)).toContain("Eggs");
    expect(t.work.tasks.summaries()).toHaveLength(1);

    expect(await tool(s, "list_tasks", { projectId: t.homeProject.id })).toContain("Buy milk");
    expect(await tool(s, "add_note", { task: t.homeTask.id, text: "Oat" })).toMatch(/Board: Personal$/);
    expect(await tool(s, "add_note", { task: "#2", text: "Free range" })).toMatch(/Board: Personal$/);
    // A session's folder settles a number both have.
    expect(
      await tool(s, "link", {
        task: "#1",
        agentSession: { harness: "claude-code", sessionId: crypto.randomUUID(), cwd: t.homeDir },
      }),
    ).toMatch(/Board: Personal$/);
  });

  it("refuses a number two boards have, with both tasks, unless the call settles it", async () => {
    const t = await twoBoards();
    const { s } = t;
    for (const [name, args] of [
      ["get_task", {}],
      ["add_note", { text: "x" }],
    ] as const) {
      const refused = await tool(s, name, { task: "#1", ...args });
      expect(refused).toMatch(/^! CONFLICT: #1 is a task on 2 boards/);
      expect(refused).toContain(`"Ship it" on "Main" (id ${t.workTask.id})`);
      expect(refused).toContain(`"Buy milk" on "Personal" (id ${t.homeTask.id})`);
    }
    expect(await tool(s, "get_task", { task: "#1", board: "personal" })).toContain("Buy milk");
    expect(await tool(s, "get_task", { task: "#1", board: t.main.id })).toContain("Ship it");
    expect(await tool(s, "get_task", { task: "#1", board: "Enterprise" })).toContain(
      '! NOT_FOUND: There is no board "Enterprise" here. Pass one of them. The boards here: "Main", "Personal".',
    );
    expect(await tool(s, "create_epic", { title: "E", tasks: ["#1"], workspacePath: t.homeDir })).toMatch(
      /Board: Personal$/,
    );
  });

  it("refuses a call about two boards at once", async () => {
    const t = await twoBoards();
    expect(await tool(t.s, "update_task", { task: t.workTask.id, addBlockedBy: [t.homeTask.id] })).toContain(
      "! CONFLICT: This call names tasks on different boards",
    );
    expect(
      await tool(t.s, "add_to_backlog", { title: "X", workspacePath: t.workDir, blockedBy: [t.homeTask.id] }),
    ).toContain('! CONFLICT: The tasks this call names are on "Personal", and the project it names is on "Main".');
    expect(t.work.tasks.summaries()).toHaveLength(1);
  });

  it("asks which of two boards with the same repository is meant", async () => {
    const t = await twoBoards();
    t.home.projects.create({ workspaceRoot: t.workDir, title: "Work too" });
    const refused = await tool(t.s, "add_to_backlog", { title: "X", workspacePath: t.workDir });
    expect(refused).toContain('! CONFLICT: This project is on 2 boards: "Main", "Personal". Pass board');
    expect(await tool(t.s, "add_to_backlog", { title: "X", workspacePath: t.workDir, board: "Personal" })).toMatch(
      /Board: Personal$/,
    );
    expect(t.work.tasks.summaries()).toHaveLength(1);
  });

  it("sends a folder no board knows to the default board, and never guesses for a write that names nothing", async () => {
    const t = await twoBoards();
    const made = await tool(t.s, "add_to_backlog", { title: "New", workspacePath: folder() });
    expect(made).toContain("Created a NEW project");
    expect(made).toMatch(/Board: Main \(the default; pass board for another: Personal\)$/);
    const refused = await tool(t.s, "add_to_backlog", { title: "Call mum", general: true });
    expect(refused).toMatch(/^! VALIDATION: Nothing in this call says which board it is for/);
    expect(refused).toContain('"Main", "Personal"');
    expect(await tool(t.s, "add_to_backlog", { title: "Call mum", general: true, board: "Personal" })).toMatch(
      /Board: Personal$/,
    );
    // Reading is another matter.
    expect(await tool(t.s, "board_overview")).toMatch(/Board: Main \(the default; pass board for another: Personal\)$/);
    expect(await tool(t.s, "get_task", { task: "#99" })).toMatch(/^! NOT_FOUND/);
  });

  it("lists the boards, and says in its instructions that there are several", async () => {
    const t = await twoBoards();
    const listed = await tool(t.s, "list_boards");
    expect(listed).toContain(`- "Main"  [id: ${t.main.id}]  ·  default  ·  1 task`);
    expect(listed).toContain(`- "Personal"  [id: ${t.personal.id}]  ·  1 task`);
    const said = await instructions(t.s);
    expect(said).toContain('This server has several boards: "Main", "Personal".');
    const without = (await tools(t.s)).filter((listing) => !listing.inputSchema.properties?.board);
    expect(without.map((listing) => listing.name)).toEqual(["list_boards"]);
  });

  it("leaves an archived board out of reading, and takes no write for one of its tasks elsewhere", async () => {
    const t = await twoBoards();
    const { s } = t;
    const old = t.home.tasks.create({ projectId: t.homeProject.id, title: "Old" });
    await archive(s, t.personal.id);
    expect(await tool(s, "get_task", { task: "#1" })).toContain("Ship it");
    const unclear = await tool(s, "add_note", { task: "#1", text: "x" });
    expect(unclear).toContain(`"Buy milk" on "Personal" (archived, read-only) (id ${t.homeTask.id})`);
    expect(await tool(s, "add_note", { task: "#1", text: "x", board: "Main" })).toMatch(/Board: Main$/);
    // It can still be read, by what only it has or by name, and not changed.
    expect(await tool(s, "get_task", { task: old.id })).toContain("Old");
    expect(await tool(s, "get_task", { task: "#1", board: "Personal" })).toContain("Buy milk");
    expect(await tool(s, "add_note", { task: old.id, text: "x" })).toMatch(
      /^! CONFLICT: The board "Personal" is archived, so nothing on it can be changed/,
    );
    // A folder it has gets no second project on another board unasked.
    expect(await tool(s, "add_to_backlog", { title: "X", workspacePath: t.homeDir })).toContain(
      '! CONFLICT: This project is on "Personal", which is archived',
    );
    // The one board that runs is all a write can mean.
    expect(await tool(s, "add_to_backlog", { title: "Any", general: true })).toContain("Board: Main");
    expect(await tool(s, "list_boards")).toContain("archived, read-only");
  });

  it("refuses every tool that may change something on an archived board before it starts", async () => {
    const t = await twoBoards();
    const { s } = t;
    const at = `/b/${t.personal.id}/mcp`;
    await archive(s, t.personal.id);
    const { integrations } = s.host.readable().find((b) => b.id === t.personal.id)!.ctx;
    const acted = [
      vi.spyOn(integrations, "mergeTaskPr"),
      vi.spyOn(integrations, "launchT3TaskThread"),
      vi.spyOn(integrations, "messageT3Thread"),
    ];
    const calls: Array<[name: string, args: Record<string, unknown>]> = [
      ["merge_task_pr", { task: "#1" }],
      ["start_task_thread", { task: "#1" }],
      ["message_task_thread", { task: "#1", text: "Go on" }],
      ["start_review", { task: "#1" }],
      ["add_note", { task: "#1", text: "x" }],
    ];
    for (const [name, args] of calls) {
      const refused = /^! CONFLICT: The board "Personal" is archived, so nothing on it can be changed/;
      expect(await tool(s, name, args, at)).toMatch(refused);
      expect(await tool(s, name, { ...args, board: "Personal" })).toMatch(refused);
    }
    for (const started of acted) expect(started).not.toHaveBeenCalled();
    expect(await tool(s, "get_task", { task: "#1" }, at)).toContain("Buy milk");
  });

  it("keeps the others within reach when one can't be opened, and guesses nothing about it", async () => {
    const t = await twoBoards();
    const path = join(t.personal.folder, "data.sqlite");
    await t.s.stop();
    writeFileSync(path, "not a database");
    for (const end of ["-wal", "-shm"]) rmSync(`${path}${end}`, { force: true });
    const s = await boardsServer(t.s.config);
    expect(await tool(s, "get_task", { task: "#1" })).toContain("Ship it");
    expect(await tool(s, "add_note", { task: "#1", text: "x" })).toContain(
      `! CONFLICT: #1 may also be on "Personal", which couldn't be opened. Pass board, or the id of the task on "Main" (${t.workTask.id}).`,
    );
    expect(await tool(s, "add_note", { task: t.workTask.id, text: "x" })).toMatch(/Board: Main$/);
    expect(await tool(s, "add_to_backlog", { title: "X", workspacePath: t.homeDir })).toContain(
      '! CONFLICT: No board knows this project, but it may be on "Personal"',
    );
    expect(await tool(s, "get_task", { task: "#1", board: "Personal" })).toContain("couldn't be opened:");
  });

  it("has a prompt it hands out say which board it is about", async () => {
    const t = await twoBoards();
    const prompt = await tool(t.s, "get_handoff_prompt", { task: t.homeTask.id, mode: "plan" });
    expect(prompt).toContain(`This is about the board "Personal"`);
    expect(prompt).toContain(`pass board: "${t.personal.id}"`);
    const several = await tool(t.s, "get_handoff_prompt", { tasks: [t.workTask.id] });
    expect(several).toContain(`pass board: "${t.main.id}"`);
  });

  it("keeps a board's own address to that board", async () => {
    const t = await twoBoards();
    const at = `/b/${t.personal.id}/mcp`;
    expect(await tool(t.s, "get_task", { task: "#1" }, at)).toContain("Buy milk");
    expect(await tool(t.s, "add_to_backlog", { title: "Any", general: true }, at)).not.toContain("Board:");
    expect(await tool(t.s, "get_task", { task: t.workTask.id }, at)).toMatch(/^! NOT_FOUND/);
    expect(await tool(t.s, "get_task", { task: "#1", board: "Main" }, at)).toContain(
      '! CONFLICT: This connection is for the board "Personal" alone',
    );
    expect((await tools(t.s, at)).map((listing) => listing.name)).not.toContain("list_boards");
    expect(await instructions(t.s, at)).not.toContain("several boards");
  });

  it("leaves the runner this server hosts out of a board's own address", async () => {
    const t = await twoBoards();
    // It sits beside every board.
    const route = vi.fn<HostedRunner["route"]>(() => ({
      to: "ambiguous",
      message: "CONFLICT: The runner has a #1 too.",
    }));
    for (const { ctx } of t.s.host.readable())
      ctx.hostedRunner = { running: () => true, route } as unknown as HostedRunner;
    expect(await tool(t.s, "get_task", { task: "#1" }, `/b/${t.personal.id}/mcp`)).toContain("Buy milk");
    expect(route).not.toHaveBeenCalled();
    // At the server's own address the call may be about one of the runner's tasks.
    expect(await tool(t.s, "get_task", { task: "#1", workspacePath: t.homeDir })).toBe(
      "! CONFLICT: The runner has a #1 too.",
    );
  });

  it("takes one call at a time, since each may be for another board", async () => {
    const t = await twoBoards();
    const call = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "add_note", arguments: { task: "#1" } },
    };
    const res = await t.s.request("/mcp", {
      method: "POST",
      headers: { accept: "application/json, text/event-stream" },
      json: [call, { ...call, id: 2 }],
    });
    expect(await res.text()).toContain("one tool call at a time");
  });

  it("asks every board's guard for the caller's credential on a cloud server", async () => {
    const s = await boardsServer({ role: "cortex", signIn: TEST_SIGN_IN });
    const { id } = await s.host.create({ name: "Personal", color: 1 }, s.host.defaultId());
    const home = servicesOf(s, id);
    home.projects.create({ title: "Home", repository: "github.com/o/home" });
    const { token } = s.server.ctx.services.devices.add({ kind: "client", name: "laptop" });
    const headers = { authorization: `Bearer ${token}` };
    const made = await tool(
      s,
      "add_to_backlog",
      { title: "Eggs", repository: "git@github.com:o/home.git" },
      "/mcp",
      headers,
    );
    expect(made).toMatch(/Board: Personal$/);
    expect(made).toContain("needs the user's approval");
    const refused = await fetch(`${s.server.url}/mcp`, { method: "POST", body: "{}" });
    expect(refused.status).toBe(401);
    expect((await fetch(`${s.server.url}${DEVICES_PATH}`, { headers })).status).toBe(403);
  });

  it("has the app the user talks to name the board of every change, since each board has a #1", async () => {
    const s = await boardsServer({ role: "cortex", signIn: TEST_SIGN_IN });
    const { id } = await s.host.create({ name: "Personal", color: 1 }, s.host.defaultId());
    const work = s.server.ctx.services;
    const home = servicesOf(s, id);
    const workTask = work.tasks.create({
      projectId: work.projects.create({ title: "Work", repository: "github.com/o/work" }).id,
      title: "Ship it",
    });
    home.tasks.create({
      projectId: home.projects.create({ title: "Home", repository: "github.com/o/home" }).id,
      title: "Buy milk",
    });
    const { token } = work.devices.add({ kind: "connector", name: "Phone app" });
    const headers = { authorization: `Bearer ${token}` };
    const told = (
      await rpc<{ instructions: string }>(
        s,
        "initialize",
        { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "app", version: "1" } },
        "/mcp",
        headers,
      )
    ).instructions;
    expect(told).toContain('several boards: "Main", "Personal"');
    expect(told).toContain("Pass board (its name) with every call that changes something");
    expect(told).not.toContain("workspacePath (your cwd");
    const offered = (await rpc<{ tools: Listed[] }>(s, "tools/list", {}, "/mcp", headers)).tools.map((t) => t.name);
    expect(offered).toContain("list_boards");
    expect(offered).not.toContain("start_task_thread");

    const guessed = await tool(s, "add_note", { task: "#1", text: "Done?" }, "/mcp", headers);
    expect(guessed).toMatch(/^! VALIDATION: A change has to name its board here/);
    expect(guessed).toContain('"Main", "Personal"');
    expect(await tool(s, "add_note", { task: "#1", text: "Done?", board: "personal" }, "/mcp", headers)).toMatch(
      /Board: Personal$/,
    );
    // A task's id is on one board only, and a read may still name nothing.
    expect(await tool(s, "add_note", { task: workTask.id, text: "Shipped?" }, "/mcp", headers)).toMatch(/Board: Main$/);
    expect(await tool(s, "board_overview", {}, "/mcp", headers)).not.toMatch(/^! /);
    // A coding agent's credential goes on finding the board from what the call names.
    const { token: laptop } = work.devices.add({ kind: "client", name: "laptop" });
    expect(
      await tool(s, "add_note", { task: "#1", text: "x", repository: "github.com/o/home" }, "/mcp", {
        authorization: `Bearer ${laptop}`,
      }),
    ).toMatch(/Board: Personal$/);
  });
});
