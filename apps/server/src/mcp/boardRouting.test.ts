import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BOARDS_PATH, COMMANDS, DEVICES_PATH, type ListedBoard } from "@repo/contracts";
import type { ZodType } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TASK_ARGUMENTS } from "../http/toolCall.ts";
import type { Services } from "../services/types.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { TEST_SIGN_IN } from "../test/harness.ts";
import { NAMELESS_TOOLS, READ_TOOLS } from "./boardRouting.ts";
import { LOCAL_SIGN_IN } from "../test/serverConfig.ts";
import { ownFetch } from "../test/ownFetch.ts";

// Which board a tool call is for (docs/features/mcp.md#several-boards).

const TIMEOUT = { timeout: 60_000 };

/**
 * A Cortex on this computer (ADR 0041): a caller here without a credential is the owner, as an agent on this computer
 * calls it. The others are a cloud server's, where each device has a credential.
 */
const LOCAL = { signIn: LOCAL_SIGN_IN };

interface Listed {
  name: string;
  inputSchema: { properties?: Record<string, unknown>; required?: string[] };
  annotations?: { readOnlyHint?: boolean };
}

async function rpc<T>(s: BoardsServer, method: string, params: unknown, at: string, headers = {}): Promise<T> {
  const res = await ownFetch(`${s.server.url}${at}`, {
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
const archive = (s: BoardsServer, id: string) => s.request(`${BOARDS_PATH}/${id}/archive`, { method: "POST" });

/** Main and Personal, each with a project of a repository of its own and a task #1. */
async function twoBoards() {
  const s = await boardsServer(LOCAL);
  const personal = await s.add("Personal");
  const [main] = (await s.list()) as [ListedBoard];
  const work = servicesOf(s, main.id);
  const home = servicesOf(s, personal.id);
  const [workRepo, homeRepo] = ["github.com/acme/work", "github.com/acme/home"];
  const workProject = work.projects.create({ repository: workRepo, title: "Work" });
  const homeProject = home.projects.create({ repository: homeRepo, title: "Home" });
  const workTask = work.tasks.create({ projectId: workProject.id, title: "Ship it" });
  const homeTask = home.tasks.create({ projectId: homeProject.id, title: "Buy milk" });
  return { s, main, personal, work, home, workRepo, homeRepo, workProject, homeProject, workTask, homeTask };
}

const cleanUp = () => stopServers();

describe("a server with one board", TIMEOUT, () => {
  afterEach(cleanUp);

  it("shows agents nothing of boards, and takes every call itself", async () => {
    const s = await boardsServer(LOCAL);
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
    for (const given of [LOCAL, { signIn: TEST_SIGN_IN }]) {
      const s = await boardsServer(given);
      await s.host.create({ name: "Personal", color: 1 });
      const headers =
        given.signIn.provider.kind === "local"
          ? {}
          : { authorization: `Bearer ${s.server.ctx.services.devices.add({ kind: "client", name: "t" }).token}` };
      const { tools: listed } = await rpc<{ tools: Listed[] }>(s, "tools/list", {}, "/mcp", headers);
      expect(listed.map((t) => t.name)).toContain("list_boards");
      expect(listed.filter((t) => t.annotations?.readOnlyHint && !READ_TOOLS.has(t.name)).map((t) => t.name)).toEqual(
        [],
      );
      const unsaid = listed.filter((t) => READ_TOOLS.has(t.name) && !t.annotations?.readOnlyHint);
      expect(unsaid.map((t) => t.name)).toEqual([]);
      // The rest say which board they are for. Those that don't aren't listed (NAMELESS_TOOLS).
      const named = [...TASK_ARGUMENTS, "projectId", "workspacePath", "repository"];
      const required = (t: Listed) => named.some((arg) => t.inputSchema.required?.includes(arg));
      const placed = (t: Listed) => named.some((arg) => arg !== "task" && t.inputSchema.properties?.[arg]);
      const nameless = listed.filter((t) => !READ_TOOLS.has(t.name) && !required(t) && !placed(t)).map((t) => t.name);
      expect(nameless).toEqual([]);
    }
  });

  it("lets a machine's agent call the tools that name no board without one", () => {
    const named = new Set([...TASK_ARGUMENTS, "projectId", "workspacePath", "repository"]);
    const place = { onMachine: true, app: false };
    const nameless = COMMANDS.flatMap(({ mcp, changes, board, input }) => {
      if (!mcp?.agents || !changes || board === "none") return [];
      const args = Object.entries(mcp.input?.(place) ?? input);
      const says = args.some(
        ([arg, type]) => named.has(arg) && (arg !== "task" || !(type as ZodType).safeParse(undefined).success),
      );
      return says ? [] : [mcp.name];
    });
    expect([...nameless, "social_post"].toSorted()).toEqual([...NAMELESS_TOOLS].toSorted());
  });
});

describe("a server with several boards", TIMEOUT, () => {
  afterEach(cleanUp);

  it("returns a task's image from its board, and no other board's", async () => {
    const t = await twoBoards();
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const image = t.home.attachments.upload({
      taskId: t.homeTask.id,
      filename: "milk.png",
      mime: "image/png",
      bytes,
    });
    const ask = (task: string) =>
      rpc<{ isError?: boolean; content: unknown[] }>(
        t.s,
        "tools/call",
        { name: "get_task_image", arguments: { task, image: image.id } },
        "/mcp",
      );
    expect((await ask(t.homeTask.id)).content).toEqual([
      { type: "text", text: "milk.png on #1 (7 B)\n\nBoard: Personal" },
      { type: "image", mimeType: "image/png", data: bytes.toString("base64") },
    ]);
    const refused = await ask(t.workTask.id);
    expect(refused.isError).toBe(true);
    expect(refused.content).toEqual([
      { type: "text", text: `NOT_FOUND: #1 has no image ${image.id}. It has no images.\n\nBoard: Main` },
    ]);
  });

  it("finds the board from the repository, the project or the task, and says which it was", async () => {
    const t = await twoBoards();
    const { s } = t;
    const made = await tool(s, "add_to_backlog", { title: "Eggs", repository: t.homeRepo });
    expect(made).toContain("Eggs");
    expect(made).toMatch(/\n\nBoard: Personal$/);
    expect(t.home.tasks.summaries().map((task) => task.title)).toContain("Eggs");
    expect(t.work.tasks.summaries()).toHaveLength(1);

    expect(await tool(s, "list_tasks", { projectId: t.homeProject.id })).toContain("Buy milk");
    expect(await tool(s, "add_note", { task: t.homeTask.id, text: "Oat" })).toMatch(/Board: Personal$/);
    expect(await tool(s, "add_note", { task: "#2", text: "Free range" })).toMatch(/Board: Personal$/);
    // The repository a call names settles a number both have.
    expect(await tool(s, "add_to_backlog", { title: "Bread", repository: t.homeRepo, blockedBy: ["#1"] })).toMatch(
      /Board: Personal$/,
    );
    expect(
      t.home.tasks
        .summaries()
        .find((task) => task.title === "Bread")
        ?.blockedBy.map((b) => b.id),
    ).toEqual([t.homeTask.id]);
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
    expect(await tool(s, "create_epic", { title: "E", tasks: ["#1"], repository: t.homeRepo })).toMatch(
      /Board: Personal$/,
    );
  });

  it("takes a board as the address of its pages has it, and asks when that is another one's name", async () => {
    const t = await twoBoards();
    const { s } = t;
    await s.json(`${BOARDS_PATH}/${t.personal.id}`, { method: "PATCH", json: { name: "At Home!" } });
    expect(await tool(s, "get_task", { task: "#1", board: "at-home" })).toContain("Buy milk");
    expect(await tool(s, "get_task", { task: "#1", board: "personal" })).toContain(
      'NOT_FOUND: There is no board "personal"',
    );
    const other = await s.add("at-home");
    const refused = await tool(s, "add_note", { task: "#1", text: "x", board: "at-home" });
    expect(refused).toMatch(/^! CONFLICT: "at-home" is the name of the board "at-home"/);
    expect(refused).toContain(other.id);
    expect(refused).toContain(t.personal.id);
    // At one board's own address too, where it may not be guessed to be that one.
    expect(await tool(s, "get_task", { task: "#1", board: "at-home" }, `/b/${t.personal.id}/mcp`)).toMatch(
      /^! CONFLICT/,
    );
    expect(await tool(s, "get_task", { task: "#1", board: t.personal.id })).toContain("Buy milk");
  });

  it("asks which board a link in capitals means too, as the page there opens in any case", async () => {
    const t = await twoBoards();
    const { s } = t;
    await s.json(`${BOARDS_PATH}/${t.personal.id}`, { method: "PATCH", json: { name: "Work!" } });
    // `/b/Work/` opens "Work!", which is older.
    const other = await s.add("Work");
    servicesOf(s, other.id).tasks.create({
      projectId: servicesOf(s, other.id).projects.general().id,
      title: "Another one",
    });
    for (const at of ["/mcp", `/b/${other.id}/mcp`, `/b/${t.personal.id}/mcp`]) {
      for (const board of ["Work", "WORK", "work"]) {
        const refused = await tool(s, "add_note", { task: "#1", text: "x", board }, at);
        expect(refused).toMatch(/^! CONFLICT: /);
        expect(refused).toContain(other.id);
        expect(refused).toContain(t.personal.id);
      }
    }
    expect(await tool(s, "get_task", { task: "#1", board: "Work!" })).toContain("Buy milk");
    expect(await tool(s, "get_task", { task: "#1", board: "WORK-2" })).toContain("Another one");
  });

  it("refuses a call about two boards at once", async () => {
    const t = await twoBoards();
    expect(await tool(t.s, "update_task", { task: t.workTask.id, addBlockedBy: [t.homeTask.id] })).toContain(
      "! CONFLICT: This call names tasks on different boards",
    );
    expect(
      await tool(t.s, "add_to_backlog", { title: "X", repository: t.workRepo, blockedBy: [t.homeTask.id] }),
    ).toContain('! CONFLICT: The tasks this call names are on "Personal", and the project it names is on "Main".');
    expect(t.work.tasks.summaries()).toHaveLength(1);
  });

  it("finds the board of a list of tasks to approve, each named beside its version", async () => {
    const s = await boardsServer({ role: "cortex", signIn: TEST_SIGN_IN });
    const { id } = await s.host.create({ name: "Personal", color: 1 });
    const [work, home] = [s.server.ctx.services, servicesOf(s, id)];
    const add = (services: Services, title: string) => {
      const projectId = services.projects.create({ title, repository: `github.com/o/${title}` }).id;
      return ["A", "B"].map((name) => {
        const task = services.tasks.create({ projectId, title: `${title} ${name}` });
        return { task: task.id, version: services.tasks.summary(task.id).gate!.version! };
      });
    };
    const [atWork, atHome] = [add(work, "work"), add(home, "home")];
    const { token } = work.devices.add({ kind: "connector", name: "Phone app" });
    const say = (tasks: unknown) => tool(s, "approve_task", { tasks }, "/mcp", { authorization: `Bearer ${token}` });
    expect(await say([atWork[0], atHome[0]])).toContain("! CONFLICT: This call names tasks on different boards");
    const done = await say(atHome);
    expect(done).toContain("2 of 2 tasks are approved.");
    expect(done).toMatch(/Board: Personal$/);
    expect(home.tasks.summaries().map((task) => task.gate!.needed)).toEqual([false, false]);
    expect(work.tasks.summaries().map((task) => task.gate!.needed)).toEqual([true, true]);
  });

  it("asks which of two boards with the same repository is meant", async () => {
    const t = await twoBoards();
    t.home.projects.create({ repository: t.workRepo, title: "Work too" });
    const refused = await tool(t.s, "add_to_backlog", { title: "X", repository: t.workRepo });
    expect(refused).toContain('! CONFLICT: This project is on 2 boards: "Main", "Personal". Pass board');
    expect(await tool(t.s, "add_to_backlog", { title: "X", repository: t.workRepo, board: "Personal" })).toMatch(
      /Board: Personal$/,
    );
    expect(t.work.tasks.summaries()).toHaveLength(1);
  });

  it("sends a repository no board knows to the default board, and never guesses for a write that names nothing", async () => {
    const t = await twoBoards();
    const made = await tool(t.s, "add_to_backlog", { title: "New", repository: "github.com/acme/new" });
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
    // A repository it has gets no second project on another board unasked.
    expect(await tool(s, "add_to_backlog", { title: "X", repository: t.homeRepo })).toContain(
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
    expect(await tool(s, "add_to_backlog", { title: "X", repository: t.homeRepo })).toContain(
      '! CONFLICT: No board knows this project, but it may be on "Personal"',
    );
    expect(await tool(s, "get_task", { task: "#1", board: "Personal" })).toMatch(
      /couldn't be opened: .*The boards here: "Main", "Personal" \(couldn't be opened\)\.$/s,
    );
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
    const { id } = await s.host.create({ name: "Personal", color: 1 });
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
    const refused = await ownFetch(`${s.server.url}/mcp`, { method: "POST", body: "{}" });
    expect(refused.status).toBe(401);
    expect((await ownFetch(`${s.server.url}${DEVICES_PATH}`, { headers })).status).toBe(403);
  });

  it("has the app the user talks to name the board of every change, since each board has a #1", async () => {
    const s = await boardsServer({ role: "cortex", signIn: TEST_SIGN_IN });
    const { id } = await s.host.create({ name: "Personal", color: 1 });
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

describe("get_automation on a server with several boards", TIMEOUT, () => {
  it("says where another board's projects have one on that is off here", async () => {
    const { s, main, personal, work, home, homeProject } = await twoBoards();
    const { id } = work.customAutomations.create({
      name: "Notes",
      trigger: { kind: "status_change", to: "done" },
      filters: { labels: [], excludeLabels: [] },
      action: { kind: "shell", command: "true" },
    } as never);
    const key = `custom:${id}`;
    work.sail.setScope("board", null, key, { mode: "inherit" });
    home.sail.setScope("project", homeProject.id, key, { mode: "on" });
    expect(await tool(s, "get_automation", {}, `/b/${main.id}/mcp`)).toContain(
      '; off; on in projects of the board "Personal"',
    );
    expect(await tool(s, "get_automation", {}, `/b/${personal.id}/mcp`)).toMatch(/; on$/m);
  });

  it("leaves out an archived project's switch, in the list as in what a change asks for", async () => {
    const { s, main, personal, work, home, homeProject } = await twoBoards();
    const notes = {
      name: "Notes",
      trigger: { kind: "status_change", to: "done" },
      filters: { labels: [], excludeLabels: [] },
      action: { kind: "shell", command: "true" },
    };
    const { id } = work.customAutomations.create(notes as never);
    const key = `custom:${id}`;
    work.sail.setScope("board", null, key, { mode: "inherit" });
    home.sail.setScope("project", homeProject.id, key, { mode: "on" });
    work.automationRequests.propose({
      replaces: id,
      automation: { ...notes, action: { kind: "shell", command: "ls" } },
    });
    const read = (board: string) => tool(s, "get_automation", { automation: key }, `/b/${board}/mcp`);
    expect(await read(main.id)).toContain('- projects of the board "Personal"');
    expect(work.automationRequests.get(id)).toMatchObject({ live: true, boards: ["Personal"] });
    expect(home.automationRequests.get(id)).toMatchObject({ live: true, projects: [{ title: "Home" }] });

    home.projects.update(homeProject.id, { archived: true });
    expect(await read(main.id)).not.toContain("Personal");
    for (const board of [work, home])
      expect(board.automationRequests.get(id)).toMatchObject({ live: false, projects: [], boards: [] });
    for (const board of [main, personal])
      expect(await tool(s, "get_automation", {}, `/b/${board.id}/mcp`)).toMatch(/; off; a change to it waits/);
  });
});
