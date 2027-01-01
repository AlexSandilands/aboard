import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DEVICES_PATH, normalizeWorkspaceKey, type AddDeviceResult } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../app.ts";
import type { Config } from "../config.ts";
import { git } from "../test/gitRepo.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { onFreePort } from "../test/moves.ts";
import { removeFolder } from "../test/removeFolder.ts";
import { LOCAL_SIGN_IN } from "../test/serverConfig.ts";
import { asOwner } from "../test/signIn.ts";
import { PROCESS_TEST_TIMEOUT, SERVER_WAIT } from "../test/timeouts.ts";
import { createConnectionFile } from "./runner/connectionFile.ts";
import { ownFetch } from "../test/ownFetch.ts";

// Which board a call of an agent on a machine is for (docs/features/fleet.md#a-machine-for-several-boards), above all
// once the board the machine first joined is gone: a real Cortex and a real runner, and an agent at its one address.

const cleanups: Array<() => Promise<void> | void> = [];
beforeEach(() => {
  for (const level of ["info", "warn", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await stopServers();
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  vi.restoreAllMocks();
});

const temp = (name: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `${name}-`)));
  cleanups.push(() => removeFolder(dir));
  return dir;
};

/** A checkout of `github.com/acme/<name>`, and a git worktree of it in a folder of its own, as T3 Code makes one. */
function checkout(name: string) {
  const main = temp(name);
  git(main, "init", "-q");
  git(main, "remote", "add", "origin", `https://github.com/acme/${name}.git`);
  git(main, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-qm", "init");
  const worktree = join(temp(`${name}-worktrees`), "wip");
  git(main, "worktree", "add", "-q", "-b", "wip", worktree);
  return { main, worktree };
}

/** A runner that has joined `cloud`, and an agent calling the runner's one address. */
async function joined(cloud: BoardsServer) {
  const made = await cloud.json<AddDeviceResult>(DEVICES_PATH, {
    method: "POST",
    json: { kind: "runner", name: "engine" },
  });
  const runner = await boardsServer(
    { role: "runner" },
    { runnerHost: { outward: { fileCheckMs: 50, retryDelay: () => 100, hold: { callMs: 2_000 } } } },
  );
  createConnectionFile(runner.config.homeDir).write({
    url: cloud.server.url,
    token: made.token,
    board: { instanceId: cloud.server.ctx.instanceId, name: "board" },
  });
  const contextOf = (id: string): AppContext => cloud.host.moving.contextOf(id)!;
  /** Its store of a board; the first store for null. */
  const store = (id: string | null) =>
    runner.server.contexts().find((ctx) => (ctx.config.basePath ?? "") === (id ? `/b/${id}` : ""));
  await vi.waitFor(
    () => expect(contextOf(cloud.host.defaultId()).integrations.fleet.list().machines[0]?.connection).toBe("connected"),
    SERVER_WAIT,
  );
  const tool = async (name: string, args: Record<string, unknown> = {}, at = "/mcp") => {
    const res = await ownFetch(`${runner.server.url}${at}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }),
    });
    const { result } = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    return { text: result.content.map((c) => c.text).join("\n"), isError: result.isError === true };
  };
  /** Several calls in one request: what the whole of it was answered with. */
  const batch = async (calls: Array<{ name: string; arguments: Record<string, unknown> }>, at = "/mcp") => {
    const res = await ownFetch(`${runner.server.url}${at}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(calls.map((params, id) => ({ jsonrpc: "2.0", id, method: "tools/call", params }))),
    });
    return res.text();
  };
  /** What an agent that connects now is told: the instructions, and the tools with their arguments. */
  const told = async () => {
    const ask = async <T>(method: string, params: unknown): Promise<T> => {
      const res = await ownFetch(`${runner.server.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 8, method, params }),
      });
      return ((await res.json()) as { result: T }).result;
    };
    const clientInfo = { name: "test", version: "1" };
    const hello = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo };
    const { instructions } = await ask<{ instructions: string }>("initialize", hello);
    const { tools } = await ask<{
      tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>;
    }>("tools/list", {});
    const taking = tools.filter((t) => t.inputSchema.properties?.board).map((t) => t.name);
    return { instructions, tools: tools.map((t) => t.name), taking };
  };
  return { runner, store, contextOf, tool, batch, told };
}

/** Its boards wait 0.2 s for a machine's news, not 8: a store isn't removed while it answers that. */
const cortex = (config: Partial<Config> = {}) =>
  onFreePort((port) =>
    boardsServer({ signIn: LOCAL_SIGN_IN, port, pollers: true, ...config }, { fleet: { pollWaitMs: 200 } }),
  );

/** Before a machine joins: this board never calls it by itself, which would make its store there, again after a removal. */
function neverCalls({ integrations }: AppContext): void {
  integrations.fleetSync.stop();
  integrations.fleet.stop();
}

/** A project of a repository on a board, with one task in it. */
function project(ctx: AppContext, name: string, task: string) {
  const made = ctx.services.projects.create({ title: name, repository: `github.com/acme/${name}` });
  asOwner(() => ctx.services.tasks.create({ projectId: made.id, title: task }));
  return made;
}

const idOf = (ctx: AppContext, title: string) => ctx.services.tasks.summaries({}).find((t) => t.title === title)!.id;

/** What a machine's project for `app` is set up with. */
const APP_REMOTE = { remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app.git" };

/** What a call was refused with; null for one that was answered. */
const refusal = ({ text, isError }: { text: string; isError: boolean }) => (isError ? text : null);
/** The runner as one from before it asked Cortex which board a call is for, or one whose Cortex doesn't answer that. */
const withoutTheAsk = (runner: BoardsServer) =>
  vi.spyOn(runner.server.ctx.outward!, "choosesBoard").mockReturnValue(false);

const notesOn = (ctx: AppContext, id: string) => ctx.services.tasks.detail(id).events.filter((e) => e.type === "note");

const titles = (ctx: AppContext) => ctx.services.tasks.summaries({}).map((t) => t.title);

/** A machine whose only store is the first: that of Side was never made, as before its board's first call. */
async function withoutSideStore() {
  const cloud = await cortex({ pollers: false });
  const side = (await cloud.host.create({ name: "Side", color: 3 })).id;
  neverCalls(cloud.host.moving.contextOf(side)!);
  const machine = await joined(cloud);
  const { store } = machine;
  expect(store(side) === undefined).toBe(true);
  return { home: cloud.host.defaultId(), side, ...machine };
}

describe("an agent on a machine whose first board is gone", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("reaches the board a first run brought in its place, from a worktree, by repository and naming nothing", async () => {
    const app = checkout("app");
    const old = await boardsServer();
    const kept = old.host.moving.contextOf(old.host.defaultId())!;
    const { id } = project(kept, "app", "From the old board");
    // As the old board server kept it: only Cortex refuses a project a folder.
    kept.db
      .prepare("UPDATE projects SET workspace_root = ?, workspace_key = ? WHERE id = ?")
      .run(app.main, normalizeWorkspaceKey(app.main), id);
    await old.stop();

    const cloud = await cortex({ oldBoardHome: old.config.homeDir });
    const starter = cloud.host.defaultId();
    const { tool, store, contextOf, told } = await joined(cloud);
    await cloud.host.bringing!.bringOld(
      { kind: "owner", id: "browser", name: "Test browser" },
      { replaceStarter: true },
    );
    expect(cloud.host.store.boards.get(starter)).toBeNull();
    const brought = cloud.host.defaultId();
    await vi.waitFor(() => expect(store(brought)).toBeDefined(), SERVER_WAIT);

    for (const [name, args] of [
      ["board_overview", { workspacePath: app.worktree }],
      ["list_tasks", { workspacePath: app.worktree }],
      ["list_tasks", { repository: "https://github.com/acme/app.git" }],
      ["board_overview", {}],
    ] as const) {
      const got = await tool(name, args);
      expect({ name, args, refused: refusal(got) }).toEqual({ name, args, refused: null });
      expect(got.text).toContain(name === "list_tasks" ? "From the old board" : "app");
      // One board again, though the machine has a store for each of two.
      expect(got.text).not.toMatch(/\nBoard: /);
    }
    expect((await told()).taking).toEqual([]);
    expect(refusal(await tool("add_to_backlog", { title: "From a worktree", workspacePath: app.worktree }))).toBeNull();
    expect(titles(contextOf(brought))).toContain("From a worktree");
    expect(
      contextOf(brought)
        .services.projects.list()
        .filter((p) => p.repository === "github.com/acme/app"),
    ).toHaveLength(1);
  });

  it("reaches the boards that run once its first board was archived and then deleted by hand, an older runner's too", async () => {
    const app = checkout("app");
    const cloud = await cortex();
    const home = cloud.host.defaultId();
    const side = (await cloud.host.create({ name: "Side", color: 3 })).id;
    const { runner, tool, store, contextOf } = await joined(cloud);
    await vi.waitFor(() => expect(store(side)).toBeDefined(), SERVER_WAIT);
    const ours = project(contextOf(home), "app", "On the first board");
    project(contextOf(side), "app", "On the side board");
    // The user chose the folder for the first board's project: the machine's first store has it still.
    store(null)!.services.workingCopies.adoptProject({ id: ours.id, title: "app", ...APP_REMOTE }, app.main);
    const { name } = cloud.host.store.boards.get(home)!;
    const reached = async (which: string, tries: Array<Record<string, unknown>>) => {
      for (const args of tries) {
        const got = await tool("list_tasks", args);
        expect({ which, args, refused: refusal(got) }).toEqual({ which, args, refused: null });
        expect(got.text).toContain("On the side board");
      }
    };
    const folders = [{ workspacePath: app.main }, { workspacePath: app.worktree }];
    const byRepository = { repository: "github.com/acme/app" };

    await cloud.host.archive(home);
    await reached("archived", [...folders, byRepository]);
    expect(refusal(await tool("board_overview"))).toBeNull();
    // Only one board runs, so a write that names nothing can be for no other.
    expect(refusal(await tool("add_to_backlog", { title: "Errand", general: true }))).toBeNull();
    expect(titles(contextOf(side))).toEqual(["On the side board", "Errand"]);

    const older = withoutTheAsk(runner);
    await reached("archived, asked by an older runner", [byRepository]);
    // Its number is still one task: the board that is gone has none to find.
    expect((await tool("get_task", { task: "#1" })).text).toContain("On the side board");
    const third = (await cloud.host.create({ name: "Third", color: 5 })).id;
    await vi.waitFor(() => expect(store(third)).toBeDefined(), SERVER_WAIT);
    expect(refusal(await tool("board_overview"))).toMatch(/first joined is archived: name a task or a project/);
    await cloud.host.delete(home, name);
    expect(refusal(await tool("board_overview"))).toMatch(/first joined was deleted: name a task or a project/);
    older.mockRestore();

    await cloud.host.archive(third);
    await reached("deleted", [...folders, byRepository]);
    expect(refusal(await tool("board_overview"))).toBeNull();
  });
});

describe("an agent on a machine of a server with several boards", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  async function twoBoards() {
    const cloud = await cortex();
    const home = cloud.host.defaultId();
    const side = (await cloud.host.create({ name: "Side", color: 3 })).id;
    const machine = await joined(cloud);
    await vi.waitFor(() => expect(machine.store(side)).toBeDefined(), SERVER_WAIT);
    return { cloud, home, side, ...machine };
  }

  it("goes by the task, project, worktree or repository it names, and is refused where two boards fit", async () => {
    const [app, kit] = [checkout("app"), checkout("tool")];
    const { cloud, home, side, runner, tool, store, contextOf } = await twoBoards();
    const ours = project(contextOf(home), "app", "App at home");
    const theirs = project(contextOf(side), "app", "App at the side");
    project(contextOf(side), "tool", "Tool at the side");
    const listed = async (args: Record<string, unknown>) => (await tool("list_tasks", args)).text;
    const adds = async (args: Record<string, unknown>) => {
      expect(refusal(await tool("add_to_backlog", args))).toBeNull();
      expect(titles(contextOf(side))).toContain(args.title);
      expect(titles(contextOf(home))).not.toContain(args.title);
    };

    // One board has the repository.
    for (const args of [{ repository: "github.com/acme/tool" }, { workspacePath: kit.worktree }]) {
      expect(await listed(args)).toContain("Tool at the side");
    }
    await adds({ title: "Sharpen it", workspacePath: kit.worktree });
    // Both do, and a project's id is one's.
    const unclear = refusal(await tool("list_tasks", { workspacePath: app.worktree }));
    expect(unclear).toMatch(/^CONFLICT: This project is on 2 boards: .*"Side"/);
    expect(unclear).toMatch(/pass board/i);
    expect(await listed({ projectId: ours.id })).toContain("App at home");

    // It names nothing: a read is the default board's to answer, and a write is refused.
    const read = await listed({});
    expect(read).toContain("App at home");
    expect(read).not.toContain("at the side");
    const write = refusal(await tool("add_to_backlog", { title: "Errand", general: true }));
    expect(write).toMatch(/^VALIDATION: Nothing in this call says which board it is for\..*"Side"/);
    // A task no board has is said to be missing, not to need a board.
    expect(refusal(await tool("add_note", { task: "#99", text: "Hello" }))).toMatch(/^NOT_FOUND/);

    // Once one of them has its folder on this machine, a worktree of that checkout is that board's.
    store(null)!.services.workingCopies.adoptProject({ id: ours.id, title: "app", ...APP_REMOTE }, app.main);
    expect(await listed({ workspacePath: app.worktree })).toContain("App at home");
    // But a task it names says more than the folder.
    const blocker = idOf(contextOf(side), "App at the side");
    await adds({ title: "After it", workspacePath: app.main, blockedBy: [blocker] });

    // The checkout is both boards', and a worktree one of them made there is that one's.
    store(side)!.services.workingCopies.adoptProject({ id: theirs.id, title: "app", ...APP_REMOTE }, app.main);
    expect(refusal(await tool("list_tasks", { workspacePath: app.main }))).toMatch(/^CONFLICT: .*2 boards/);
    const worktreesDir = join(runner.config.homeDir, "boards", side, "worktrees");
    mkdirSync(worktreesDir, { recursive: true });
    const own = join(worktreesDir, "task");
    git(app.main, "worktree", "add", "-q", "-b", "task", own);
    expect(await listed({ workspacePath: own })).toContain("App at the side");
    await adds({ title: "From its worktree", workspacePath: own });

    // No machine can reach an archived board, so nothing else answers for it.
    await cloud.host.archive(side);
    const archived = refusal(await tool("list_tasks", { repository: "github.com/acme/tool" }));
    expect(archived).toMatch(/^CONFLICT: This call is for "Side", which is archived/);
  });

  it("says the board can't be reached rather than guess which it is", async () => {
    const { cloud, runner, tool } = await twoBoards();
    await cloud.stop();
    await vi.waitFor(() => expect(runner.server.ctx.outward!.choosesBoard()).toBeNull(), SERVER_WAIT);
    expect(refusal(await tool("board_overview"))).toMatch(/^UNAVAILABLE: .* can't be reached from/);
  });

  it("reaches a board this machine has no store of yet, which is made then, and is refused what may be for either", async () => {
    const { home, side, runner, tool, batch, store, contextOf } = await withoutSideStore();
    project(contextOf(home), "app", "At home");
    project(contextOf(side), "tool", "At the side");
    const both = [home, side].map((board, i) => idOf(contextOf(board), ["At home", "At the side"][i]!));
    const note = { task: "#1", text: "Whose?" };
    const errand = { title: "Errand", general: true, board: "Side" };
    const together = /Send one tool call at a time/;
    const got = refusal(await tool("add_note", note));
    expect(got).toMatch(/^CONFLICT: #1 is a task on 2 boards/);
    for (const id of both) expect(got).toContain(id);
    expect(await batch([{ name: "add_note", arguments: note }])).toMatch(together);
    // Nor with a Cortex that doesn't answer which board it is, which this one store would take them all for.
    const older = withoutTheAsk(runner);
    expect(await batch([{ name: "add_to_backlog", arguments: errand }])).toMatch(together);
    older.mockRestore();
    for (const [i, board] of [home, side].entries()) {
      expect(notesOn(contextOf(board), both[i]!)).toEqual([]);
      expect(titles(contextOf(board))).not.toContain("Errand");
    }
    expect(store(side) === undefined).toBe(true);

    const { fleet } = contextOf(home).integrations;
    for (const [name, args] of [
      ["list_tasks", { repository: "github.com/acme/tool" }],
      ["get_task", { task: both[1] }],
      ["add_to_backlog", errand],
    ] as const) {
      const reached = await tool(name, args);
      expect({ name, refused: refusal(reached) }).toEqual({ name, refused: null });
      expect(reached.text).toContain(name === "add_to_backlog" ? "Errand" : "At the side");
      expect(store(side) === undefined, `no store after ${name}`).toBe(false);
      await vi.waitFor(() => fleet.dropStore(fleet.list().machines[0]!.id, side), SERVER_WAIT);
      expect(store(side) === undefined, `no store after ${name}`).toBe(true);
    }
    expect(titles(contextOf(side)).toSorted()).toEqual(["At the side", "Errand"]);
    expect(titles(contextOf(home))).toEqual(["At home"]);
  });

  it("never changes another board when the one chosen is archived before the call gets there", async () => {
    const { cloud, home, side, runner, tool, contextOf } = await twoBoards();
    project(contextOf(home), "app", "At home");
    const outward = runner.server.ctx.outward!;
    const ask = outward.ask.bind(outward);
    const chosen: unknown[] = [];
    vi.spyOn(outward, "ask").mockImplementation(async (board, method, ...rest) => {
      const answer = await ask(board, method, ...rest);
      if (method === "chooseBoard") {
        chosen.push(answer);
        await cloud.host.archive(home);
        project(contextOf(side), "tool", "At the side");
      }
      return answer;
    });
    // Its number is the other board's task now, and that is the only board that runs.
    expect(refusal(await tool("add_note", { task: "#1", text: "For home" }))).toMatch(/first joined is archived/);
    expect(chosen).toMatchObject([{ store: null }]);
    expect(notesOn(contextOf(side), idOf(contextOf(side), "At the side"))).toEqual([]);
  });
});

describe("an agent on a machine that names the board", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  /**
   * As after old boards were brought in and the same folder was added on the default board: a folder project there, and
   * the project of that checkout's repository on Side.
   */
  async function oneFolderOnTwoBoards() {
    const app = checkout("app");
    const cloud = await cortex();
    const home = cloud.host.defaultId();
    const side = (await cloud.host.create({ name: "Side", color: 3 })).id;
    const machine = await joined(cloud);
    await vi.waitFor(() => expect(machine.store(side)).toBeDefined(), SERVER_WAIT);
    const ofHome = machine.contextOf(home);
    const machineId = ofHome.integrations.fleet.list().machines[0]!.id;
    const ours = ofHome.services.projects.create({ title: "app", onMachine: { machineId, folder: app.main } });
    asOwner(() => ofHome.services.tasks.create({ projectId: ours.id, title: "App at home" }));
    const theirs = project(machine.contextOf(side), "app", "App at the side");
    // Both boards have the folder set up on the machine: the first by the project's own, Side by the user's choice.
    machine.store(side)!.services.workingCopies.adoptProject({ id: theirs.id, title: "app", ...APP_REMOTE }, app.main);
    machine.store(null)!.services.workingCopies.adoptProject({ id: ours.id, title: "app", ...APP_REMOTE }, app.main);
    const homeName = cloud.host.store.boards.get(home)!.name;
    return { app, cloud, home, homeName, side, ours, theirs, ...machine };
  }

  it("files, reads and moves a task from a folder two boards have a project for, by the board or the project", async () => {
    const { app, home, homeName, side, ours, theirs, tool, contextOf } = await oneFolderOnTwoBoards();
    const [ofHome, ofSide] = [contextOf(home), contextOf(side)];
    const here = { workspacePath: app.worktree };
    const unclear = refusal(await tool("add_to_backlog", { ...here, title: "Whose?" }));
    expect(unclear).toMatch(/^CONFLICT: This project is on 2 boards: /);
    expect(unclear).toContain(`The boards here: "${homeName}", "Side".`);
    expect(unclear).toMatch(/Pass board/);
    const plan = { phases: [{ title: "Do it", steps: [{ title: "Do it" }] }] };
    for (const [name, args] of [
      ["add_to_backlog", { ...here, title: "By name", board: "sIDE" }],
      ["create_task", { ...plan, title: "By project", projectId: theirs.id }],
    ] as const) {
      expect((await tool(name, args)).text).toMatch(/\n\nBoard: Side$/);
    }
    expect(refusal(await tool("create_task", { ...plan, ...here, title: "By id", board: home }))).toBeNull();
    // Each in the project that was there: the folder's on one board, the repository's on the other.
    const inProject = (ctx: AppContext, projectId: string) =>
      ctx.services.tasks
        .summaries({ projectId })
        .map((t) => t.title)
        .toSorted();
    expect(inProject(ofSide, theirs.id)).toEqual(["App at the side", "By name", "By project"]);
    expect(inProject(ofHome, ours.id)).toEqual(["App at home", "By id"]);
    expect([titles(ofSide).length, titles(ofHome).length]).toEqual([3, 2]);

    expect(refusal(await tool("list_tasks", { workspacePath: app.main }))).toMatch(/on 2 boards: .*Pass board/);
    const listed = await tool("list_tasks", { workspacePath: app.main, board: "Side" });
    expect(listed.text).toContain("App at the side");
    expect(listed.text).not.toContain("App at home");
    vi.stubEnv("HOME", dirname(app.main));
    vi.stubEnv("USERPROFILE", dirname(app.main));
    const short = { workspacePath: `~/${basename(app.main)}` };
    expect(refusal(await tool("list_tasks", short))).toMatch(/on 2 boards: .*Pass board/);
    expect((await tool("list_tasks", { ...short, board: "Side" })).text).toContain("App at the side");
    vi.unstubAllEnvs();

    // Both boards number from 1, and the folder says nothing of which is meant.
    const { id, number } = ofSide.services.tasks.summaries({}).find((t) => t.title === "By name")!;
    const other = project(ofSide, "other", "Elsewhere");
    asOwner(() => ofSide.services.tasks.update(id, { projectId: other.id }, "user"));
    const move = { task: `#${number}`, moveToWorkspacePath: app.worktree };
    const whose = refusal(await tool("update_task", move));
    expect(whose).toMatch(/^CONFLICT: #2 is a task on 2 boards/);
    expect(whose).toContain("with its board as board");
    expect((await tool("update_task", { ...move, board: "Side" })).text).toMatch(/Board: Side$/);
    expect(ofSide.services.tasks.summary(id).projectId).toBe(theirs.id);
    expect(refusal(await tool("update_task", { task: id, moveToProjectId: other.id }))).toBeNull();
    expect(ofSide.services.tasks.summary(id).projectId).toBe(other.id);
    // The default board, when it was only the default, says there are others.
    expect((await tool("board_overview")).text).toMatch(
      new RegExp(`Board: ${homeName} \\(the default; pass board for another: Side\\)$`),
    );
  });

  it("goes by the board before what else the call names, and is refused one it can't reach", async () => {
    const { cloud, home, homeName, side, ours, tool, contextOf } = await oneFolderOnTwoBoards();
    // Side has no such project or task, and no other board is looked in.
    const elsewhere = await tool("list_tasks", { projectId: ours.id, board: "Side" });
    expect(elsewhere.text).toMatch(/^No tasks yet[^]*Board: Side$/);
    const atHome = idOf(contextOf(home), "App at home");
    expect(refusal(await tool("add_note", { task: atHome, text: "x", board: "Side" }))).toMatch(/^NOT_FOUND/);
    expect(notesOn(contextOf(home), atHome)).toEqual([]);

    expect(refusal(await tool("add_to_backlog", { title: "X", general: true, board: "Work" }))).toBe(
      `NOT_FOUND: There is no board "Work" here. Pass one of them. The boards here: "${homeName}", "Side".`,
    );
    // A board's own address, as its runs have, is that board's alone.
    const own = `/b/${side}/mcp`;
    const errand = { title: "Errand", general: true };
    expect(refusal(await tool("add_to_backlog", { ...errand, board: homeName }, own))).toBe(
      `CONFLICT: This connection is for one board alone, so it can't reach "${homeName}".`,
    );
    expect(titles(contextOf(side))).not.toContain("Errand");
    expect(refusal(await tool("add_to_backlog", { ...errand, board: "side" }, own))).toBeNull();
    expect(titles(contextOf(side))).toContain("Errand");

    await cloud.host.archive(side);
    expect((await tool("board_overview")).text).toMatch(new RegExp(`Board: ${homeName} \\(the default\\)$`));
    const archived = refusal(await tool("list_tasks", { board: "Side" }));
    expect(archived).toMatch(/^CONFLICT: .*"Side", which is archived.*The boards here: /);
  });

  it("changes no board at another's address, however that is written or the calls are sent", async () => {
    const { home, homeName, side, runner, batch, contextOf } = await oneFolderOnTwoBoards();
    const send = async (at: string) => {
      const res = await ownFetch(`${runner.server.url}${at}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "add_to_backlog", arguments: { title: "Errand", general: true, board: homeName } },
        }),
      });
      return res.text();
    };
    // Two boards in one address: the store's app would take the second off as the runner does the first.
    for (const at of [`/b/${side}/b/${home}/mcp`, `/b/${side}/%62/${home}/mcp`]) {
      expect(await send(at)).toContain("An address names one board");
    }
    for (const at of [`/b/${side}/%6Dcp`, `/%62/${side}/mcp`]) {
      expect({ at, text: await send(at) }).toEqual({ at, text: expect.stringContaining("is for one board alone") });
    }
    // Sent together, where one may name another board.
    const errand = { name: "add_to_backlog", arguments: { title: "Errand", general: true, board: homeName } };
    expect(await batch([errand], `/b/${side}/mcp`)).toMatch(/Send one tool call at a time/);
    // An encoded backslash stays one, and so makes no other path.
    expect(await send(`/b/${side}/x%5C..%5Cmcp`)).not.toContain("jsonrpc");
    for (const board of [home, side]) expect(titles(contextOf(board))).not.toContain("Errand");
    // The runner's one address is routed however it is written.
    expect(await send("/%6Dcp")).toContain(`Board: ${homeName}`);
    expect(titles(contextOf(home))).toContain("Errand");
  });

  it("is refused a named board by a Cortex from before the argument, never answered by another one", async () => {
    const { app, home, homeName, side, ours, runner, tool, contextOf } = await oneFolderOnTwoBoards();
    const outward = runner.server.ctx.outward!;
    const ask = outward.ask.bind(outward);
    // As that version does: it drops the board from the ask, and goes by the rest of the call.
    const older = vi.spyOn(outward, "ask").mockImplementation(async (board, method, params, ...rest) => {
      if (method !== "chooseBoard") return ask(board, method, params, ...rest);
      const { board: _, ...known } = params as Record<string, unknown>;
      return ask(board, method, known, ...rest);
    });
    const errand = { title: "Errand", projectId: ours.id };
    const refusedByAll = async () => {
      for (const [args, at] of [
        [{ ...errand, board: "Side" }, "/mcp"],
        [{ ...errand, board: homeName }, `/b/${side}/mcp`],
      ] as const) {
        expect(refusal(await tool("add_to_backlog", args, at))).toMatch(/^CONFLICT: .* can't take board/);
      }
      for (const board of [home, side]) expect(titles(contextOf(board))).not.toContain("Errand");
    };
    await refusedByAll();
    // A call that names none goes as it did.
    expect(refusal(await tool("list_tasks", { projectId: ours.id }))).toBeNull();
    older.mockRestore();
    withoutTheAsk(runner);
    await refusedByAll();
    expect(refusal(await tool("list_tasks", { workspacePath: app.main, board: "Side" }))).toMatch(/can't take board/);
    // By what the machine's stores have then: a task's id is in one, and a repository says nothing to it.
    const theirs = { task: idOf(contextOf(side), "App at the side") };
    expect((await tool("get_task", theirs)).text).toContain("App at the side");
    expect((await tool("list_tasks", { repository: "github.com/acme/app" })).text).not.toContain("App at the side");
  });

  it("is told its board's store is gone when that is removed while Cortex is asked about the call", async () => {
    const cloud = await cortex({ pollers: false });
    const side = (await cloud.host.create({ name: "Side", color: 3 })).id;
    neverCalls(cloud.host.moving.contextOf(side)!);
    const { runner, store, tool, contextOf } = await joined(cloud);
    // As the server removes a deleted board's store: through a board that runs.
    const { fleet } = contextOf(cloud.host.defaultId()).integrations;
    expect(refusal(await tool("list_tasks", { board: "Side" }))).toBeNull();
    const outward = runner.server.ctx.outward!;
    const ask = outward.ask.bind(outward);
    const stillThere: boolean[] = [];
    vi.spyOn(outward, "ask").mockImplementation(async (board, method, ...rest) => {
      const answer = await ask(board, method, ...rest);
      if (method === "chooseBoard") {
        await vi.waitFor(() => fleet.dropStore(fleet.list().machines[0]!.id, side), SERVER_WAIT);
        stillThere.push(store(side) !== undefined);
      }
      return answer;
    });
    const res = await ownFetch(`${runner.server.url}/b/${side}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "list_tasks", arguments: { board: "Side" } },
      }),
    });
    expect(stillThere).toEqual([false]);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("This machine has no store of that board");
  });
});
