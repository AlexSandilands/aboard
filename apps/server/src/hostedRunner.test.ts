import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  JOIN_CODES_PATH,
  type FleetResponse,
  type HostedRunnerPairingCode,
  type HostedRunnerStatus,
  type NewJoinCode,
} from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { createConnectionFile } from "./integrations/fleet/connectionFile.ts";
import { createHostedRunner, type CallNames, type HostedServer } from "./hostedRunner.ts";
import { startServer, type RunningServer } from "./server.ts";
import type { Services } from "./services/types.ts";
import { harnessHomesFrom } from "./services/skillSync.ts";
import { withoutProcesses } from "./test/harness.ts";
import { DISK_TEST_TIMEOUT } from "./test/timeouts.ts";

// A board that also runs tasks for another board (docs/features/fleet.md#a-board-that-is-also-a-runner),
// with real servers: board A hosts the runner, board B pairs with it and hands it a task.

const dirs: string[] = [];
const servers: RunningServer[] = [];
const configs = new Map<RunningServer, Config>();
afterEach(async () => {
  for (const server of servers.splice(0).reverse()) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

async function startBoard(overrides: Partial<Config> = {}): Promise<RunningServer> {
  const homeDir = mkdtempSync(join(tmpdir(), `${BRAND.id}-hosted-`));
  dirs.push(homeDir);
  const config: Config = {
    role: "board",
    port: 0,
    webPort: 5317,
    host: "127.0.0.1",
    bind: "loopback",
    homeDir,
    dbPath: join(homeDir, "data.sqlite"),
    token: null,
    webDist: null,
    t3Home: "/nonexistent",
    pollers: false,
    userHome: "/nonexistent",
    harnessHomes: harnessHomesFrom({}, "/nonexistent"),
    sessionDirs: {
      claudeDir: "/nonexistent/.claude",
      copilotDir: "/nonexistent/.copilot",
      antigravityDir: "/nonexistent/.gemini/antigravity-cli",
      antigravityAppDir: "/nonexistent/.gemini/antigravity",
      codexHome: "/nonexistent/.codex",
    },
    worktreesDir: join(homeDir, "worktrees"),
    attachmentsDir: join(homeDir, "attachments"),
    modelPricesPath: join(homeDir, "model-prices.json"),
    hostedRunnerPort: await freePort(),
    ...overrides,
  };
  const server = await startServer(config, withoutProcesses());
  configs.set(server, config);
  servers.push(server);
  return server;
}

const json = async <T>(res: Response | Promise<Response>): Promise<T> => {
  const r = await res;
  const body = (await r.json()) as T;
  if (!r.ok) throw new Error(`${r.status}: ${JSON.stringify(body)}`);
  return body;
};

const send = (url: string, method: string, body?: unknown) =>
  fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** One tool call on a server's `/mcp`, as an agent on that machine makes it. */
async function callTool(url: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = (await res.json()) as { id: number; result: { content: Array<{ text: string }>; isError?: boolean } };
  expect(body.id).toBe(7);
  return { text: body.result.content.map((c) => c.text).join("\n"), isError: body.result.isError === true };
}

async function generalProjectId(url: string): Promise<string> {
  const projects = await json<Array<{ id: string; title: string }>>(fetch(`${url}/api/projects`));
  return projects.find((p) => p.title === "General")!.id;
}

const createTask = async (url: string, title: string) =>
  json<{ id: string; number: number }>(
    send(`${url}/api/tasks`, "POST", {
      projectId: await generalProjectId(url),
      title,
      plan: { phases: [{ title: "Do", steps: [{ title: "It" }] }] },
    }),
  );

/** Board A with its runner on, and board B paired with that runner, holding nothing yet. */
async function pairedBoards() {
  const a = await startBoard();
  const status = await json<HostedRunnerStatus>(send(`${a.url}/api/runner`, "PATCH", { enabled: true }));
  expect(status).toMatchObject({ enabled: true, state: "running", board: null, heldTasks: 0 });
  const code = await json<HostedRunnerPairingCode>(send(`${a.url}/api/runner/pairing`, "POST"));
  expect(code.url).toBe(status.url);

  const b = await startBoard();
  const { machine } = await json<{ machine: { id: string; name: string } }>(
    send(`${b.url}/api/fleet`, "POST", { via: "code", url: code.url, code: code.code }),
  );
  return { a, b, machineId: machine.id, runnerUrl: status.url! };
}

describe("a board that also runs tasks for another board", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("is off by default, and starts and stops its runner with the setting", async () => {
    const a = await startBoard();
    expect(await json<HostedRunnerStatus>(fetch(`${a.url}/api/runner`))).toMatchObject({
      enabled: false,
      state: "off",
      url: null,
    });
    await expect(send(`${a.url}/api/runner/pairing`, "POST").then((r) => r.status)).resolves.toBe(409);

    const on = await json<HostedRunnerStatus>(send(`${a.url}/api/runner`, "PATCH", { enabled: true }));
    expect(on.state).toBe("running");
    const health = await json<{ role: string }>(fetch(`${on.url}/api/health`));
    expect(health.role).toBe("runner");
    // A runner of its own, which says it updates with the app.
    const descriptor = await json<{ instanceId: string; updatesWithApp: boolean }>(
      fetch(`${on.url}/machine/descriptor`),
    );
    expect(descriptor).toMatchObject({ instanceId: on.instanceId, updatesWithApp: true });
    expect(descriptor.instanceId).not.toBe(a.ctx.instanceId);

    const off = await json<HostedRunnerStatus>(send(`${a.url}/api/runner`, "PATCH", { enabled: false }));
    expect(off.state).toBe("off");
    await expect(fetch(`${on.url}/api/health`)).rejects.toThrow("fetch failed");
  });

  it("gives its runner the board's T3 token, then and whenever it changes", async () => {
    const a = await startBoard();
    const on = await json<HostedRunnerStatus>(send(`${a.url}/api/runner`, "PATCH", { enabled: true }));
    const runnerHasToken = async () =>
      (await json<{ t3TokenSet: boolean }>(fetch(`${on.url}/api/settings`))).t3TokenSet;
    expect(await runnerHasToken()).toBe(false);
    await json(send(`${a.url}/api/settings`, "PATCH", { t3Token: "from-the-board" }));
    expect(await runnerHasToken()).toBe(true);
    await json(send(`${a.url}/api/settings`, "PATCH", { t3Token: null }));
    expect(await runnerHasToken()).toBe(false);
  });

  it("says why its runner couldn't start", async () => {
    const taken = await startBoard();
    const a = await startBoard({ hostedRunnerPort: taken.port });
    const status = await json<HostedRunnerStatus>(send(`${a.url}/api/runner`, "PATCH", { enabled: true }));
    expect(status).toMatchObject({ enabled: true, state: "failed" });
    expect(status.error).toContain(`Port ${taken.port} is in use`);
  });

  it("starts again with the board when it was left on", async () => {
    const a = await startBoard();
    await json(send(`${a.url}/api/runner`, "PATCH", { enabled: true }));
    const config = configs.get(a)!;
    await a.close();
    servers.splice(servers.indexOf(a), 1);
    const again = await startServer(config, withoutProcesses());
    servers.push(again);
    await expect
      .poll(async () => (await json<HostedRunnerStatus>(fetch(`${again.url}/api/runner`))).state)
      .toBe("running");
  });

  it("holds another board's task apart: hands scripts' changes to the runner, refuses mixed calls", async () => {
    const { a, b, machineId, runnerUrl } = await pairedBoards();
    const status = await json<HostedRunnerStatus>(fetch(`${a.url}/api/runner`));
    expect(status.board?.instanceId).toBe(b.ctx.instanceId);

    const mine = await createTask(a.url, "A's own task");
    const theirs = await createTask(b.url, "B's task");
    await json(send(`${b.url}/api/tasks/${theirs.id}/hold`, "POST", { machineId }));
    expect((await json<HostedRunnerStatus>(fetch(`${a.url}/api/runner`))).heldTasks).toBe(1);

    // Not on A's board, its lists or its API.
    const listed = await json<Array<{ id: string }>>(fetch(`${a.url}/api/tasks`));
    expect(listed.map((t) => t.id)).toEqual([mine.id]);
    expect(() => a.ctx.services.tasks.summary(theirs.id)).toThrow(/not found/i);
    const snapshot = await (await fetch(`${a.url}/api/board`)).text();
    expect(snapshot).toContain(mine.id);
    expect(snapshot).not.toContain(theirs.id);
    // Nor in A's backups, or its stats, which read the same tables.
    expect(JSON.stringify(a.ctx.services.backup.dump())).not.toContain(theirs.id);
    const overview = await callTool(a.url, "list_tasks", {});
    expect(overview.text).toContain("A's own task");
    expect(overview.text).not.toContain("B's task");

    // An agent on this machine reads and changes it through A's MCP, by its id: the runner's copy changes.
    const read = await callTool(a.url, "get_task", { task: theirs.id });
    expect(read.isError).toBe(false);
    expect(read.text).toContain("B's task");
    const moved = await callTool(a.url, "move_task", { task: theirs.id, status: "in_progress" });
    expect(moved.isError).toBe(false);
    expect(() => a.ctx.services.tasks.summary(theirs.id)).toThrow(/not found/i);
    const runnerCopy = await json<{ status: string }>(fetch(`${runnerUrl}/api/tasks/${theirs.id}`));
    expect(runnerCopy.status).toBe("in_progress");
    // And B, which owns it, gets the change from the runner's log.
    await expect
      .poll(async () => (await json<{ status: string }>(fetch(`${b.url}/api/tasks/${theirs.id}`))).status, {
        timeout: 15_000,
      })
      .toBe("in_progress");

    // A script on this machine gets the same through A's REST address; a browser never does.
    const viaRest = await fetch(`${a.url}/api/tasks/${theirs.id}`);
    expect(((await viaRest.json()) as { title: string }).title).toBe("B's task");
    const fromBrowser = await fetch(`${a.url}/api/tasks/${theirs.id}`, { headers: { origin: a.url } });
    expect(fromBrowser.status).toBe(404);

    // An agent asking for the user on B's task reaches B's inbox, never A's.
    const ask = await callTool(a.url, "request_attention", { task: theirs.id, message: "Which parser?" });
    expect(ask.isError).toBe(false);
    await expect
      .poll(async () => JSON.stringify(await json(fetch(`${b.url}/api/notifications`))), { timeout: 15_000 })
      .toContain("Which parser?");
    expect(JSON.stringify(await json(fetch(`${a.url}/api/notifications`)))).not.toContain("Which parser?");

    // A's own task is A's.
    const own = await callTool(a.url, "get_task", { task: mine.id });
    expect(own.text).toContain("A's own task");

    // A script's change to the held task goes to the runner; a browser's read never reaches it.
    const noted = await send(`${a.url}/api/tasks/${theirs.id}/notes`, "POST", { text: "From a script here" });
    expect(noted.status).toBe(201);
    const copy = await json<{ lastNote: { text: string } }>(fetch(`${runnerUrl}/api/tasks/${theirs.id}`));
    expect(copy.lastNote.text).toBe("From a script here");
    // A same-origin GET carries no Origin, but a browser's always carries Sec-Fetch-*.
    const fromPage = await fetch(`${a.url}/api/tasks/${theirs.id}`, { headers: { "sec-fetch-site": "same-origin" } });
    expect(fromPage.status).toBe(404);

    // One call naming tasks of both boards is refused.
    const both = await callTool(a.url, "get_handoff_prompt", { tasks: [mine.id, theirs.id] });
    expect(both.isError).toBe(true);
    expect(both.text).toContain("make one call for each");
  });

  it("refuses a task number both boards use, naming both ids", async () => {
    const { a, b, machineId } = await pairedBoards();
    const mine = await createTask(a.url, "A's own task");
    const theirs = await createTask(b.url, "B's task");
    expect(mine.number).toBe(theirs.number);
    await json(send(`${b.url}/api/tasks/${theirs.id}/hold`, "POST", { machineId }));

    const both = await callTool(a.url, "update_step", { task: `#${mine.number}`, step: "1.1", status: "done" });
    expect(both.isError).toBe(true);
    expect(both.text).toContain(mine.id);
    expect(both.text).toContain(theirs.id);
    // Neither changed.
    expect(a.ctx.services.tasks.detail(mine.id).phases[0]?.steps[0]?.status).toBe("todo");

    // The same through the board's REST address, for a script: refused with both ids, and A's task is untouched.
    const viaRest = await send(`${a.url}/api/tasks/${encodeURIComponent(`#${mine.number}`)}/notes`, "POST", {
      text: "Meant for B's task",
    });
    expect(viaRest.status).toBe(409);
    const refused = JSON.stringify(await viaRest.json());
    expect(refused).toContain(mine.id);
    expect(refused).toContain(theirs.id);
    const read = await fetch(`${a.url}/api/tasks/${mine.number}`);
    expect(read.status).toBe(409);
    expect(a.ctx.services.tasks.detail(mine.id).lastNote).toBeNull();

    // A folder in the runner's data dir says whose it is.
    const runnerHome = join(configs.get(a)!.homeDir, "runner", "worktrees", "some-task");
    const byFolder = await callTool(a.url, "get_task", {
      task: `#${mine.number}`,
      workspacePath: runnerHome,
    });
    expect(byFolder.text).toContain("B's task");
  });

  it("knows a worktree of the runner's clone made outside its data dir as the runner's", async () => {
    const { a, b } = await pairedBoards();
    const projectsOf = async (url: string) =>
      (await json<Array<{ title: string }>>(fetch(`${url}/api/projects`))).map((p) => p.title).sort();
    const before = await projectsOf(a.url);
    // A clone of the runner's, and a worktree of it where T3 Code puts a thread's: outside the runner's data dir.
    const clone = join(configs.get(a)!.homeDir, "runner", "repos", "app");
    mkdirSync(clone, { recursive: true });
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });
    git(clone, "init", "--quiet");
    writeFileSync(join(clone, "README.md"), "hello\n");
    git(clone, "add", ".");
    git(clone, "commit", "--quiet", "-m", "init");
    const elsewhere = mkdtempSync(join(tmpdir(), `${BRAND.id}-t3-worktrees-`));
    dirs.push(elsewhere);
    git(clone, "worktree", "add", "--quiet", join(elsewhere, "thread"));

    // It answers from the runner, which numbers a task once B has polled it.
    await expect
      .poll(
        async () =>
          (
            await callTool(a.url, "add_to_backlog", {
              title: "A follow-up for B",
              workspacePath: join(elsewhere, "thread"),
            })
          ).text,
        { timeout: 15_000 },
      )
      .not.toMatch(/^[A-Z_]+:/);
    // Not a project, or a task, on A.
    expect(await projectsOf(a.url)).toEqual(before);
    expect(await (await fetch(`${a.url}/api/board`)).text()).not.toContain("A follow-up for B");
    // B gets it from the runner.
    await expect
      .poll(async () => (await fetch(`${b.url}/api/board`)).text(), { timeout: 15_000 })
      .toContain("A follow-up for B");
  });

  it("won't pair with the board it runs in", async () => {
    const a = await startBoard();
    await json(send(`${a.url}/api/runner`, "PATCH", { enabled: true }));
    const code = await json<HostedRunnerPairingCode>(send(`${a.url}/api/runner/pairing`, "POST"));
    const res = await send(`${a.url}/api/fleet`, "POST", { via: "code", url: code.url, code: code.code });
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain("board's own machine");
  });

  it("joins its runner to another board with that board's code, switching it on", async () => {
    const a = await startBoard();
    const b = await startBoard();
    const { code } = await json<NewJoinCode>(send(`${b.url}${JOIN_CODES_PATH}`, "POST"));
    const status = await json<HostedRunnerStatus>(send(`${a.url}/api/runner/join`, "POST", { url: b.url, code }));
    expect(status).toMatchObject({ enabled: true, state: "running" });
    expect(status.board?.instanceId).toBe(b.ctx.instanceId);
    // The runner reads the file it was given and connects, as after `connect`.
    await expect
      .poll(async () => (await json<FleetResponse>(fetch(`${b.url}/api/fleet`))).machines.map((m) => m.connection), {
        timeout: 15_000,
      })
      .toEqual(["connected"]);
    expect((await json<FleetResponse>(fetch(`${b.url}/api/fleet`))).machines[0]?.instanceId).toBe(status.instanceId);

    // A machine serves one board: a second join is refused before any code is sent.
    const again = await send(`${a.url}/api/runner/join`, "POST", { url: b.url, code: "K7P4-9QXM" });
    expect(again.status).toBe(409);
    expect(JSON.stringify(await again.json())).toContain("already runs tasks for");
  });

  it("puts the switch back when a runner switched off still works for another board", async () => {
    const a = await startBoard();
    const b = await startBoard();
    const { code } = await json<NewJoinCode>(send(`${b.url}${JOIN_CODES_PATH}`, "POST"));
    await json(send(`${a.url}/api/runner/join`, "POST", { url: b.url, code }));
    await json(send(`${a.url}/api/runner`, "PATCH", { enabled: false }));

    const again = await send(`${a.url}/api/runner/join`, "POST", { url: b.url, code: "K7P4-9QXM" });
    expect(again.status).toBe(409);
    expect(JSON.stringify(await again.json())).toContain("already runs tasks for");
    // Left on, it would go back to work for B.
    expect(await json<HostedRunnerStatus>(fetch(`${a.url}/api/runner`))).toMatchObject({
      enabled: false,
      state: "off",
    });
  });

  it("puts the switch back and says why when the board refuses the code", async () => {
    const a = await startBoard();
    const b = await startBoard();
    const res = await send(`${a.url}/api/runner/join`, "POST", { url: b.url, code: "K7P4-9QXM" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/code/i);
    expect(await json<HostedRunnerStatus>(fetch(`${a.url}/api/runner`))).toMatchObject({
      enabled: false,
      state: "off",
    });
  });

  it("unpairs the board it works for", async () => {
    const { a } = await pairedBoards();
    const status = await json<HostedRunnerStatus>(send(`${a.url}/api/runner/pairing`, "DELETE"));
    expect(status.board).toBeNull();
  });
});

/** A task as `route` sees it: its id and number on one side. */
interface StubTask {
  id: string;
  number: number;
  title: string;
  role?: "held" | "reference";
}

function stubServices(tasks: StubTask[], projects: string[] = []): Services {
  const find = (ref: string) => tasks.find((t) => t.id === ref || `#${t.number}` === ref || String(t.number) === ref);
  let setting = { enabled: true, bind: "loopback" as const };
  let t3Token: string | null = null;
  let t3Access: "operate" | "read-only" | null = null;
  return {
    tasks: {
      resolveId: (ref: string) => {
        const task = find(ref);
        if (!task) throw new Error("not found");
        return task.id;
      },
      summary: (id: string) => ({ ...find(id)!, numberPrefix: null }),
    },
    workingCopies: { role: (id: string) => find(id)?.role ?? null, heldIds: () => [] },
    fleetAuth: { pairings: () => [{ board: { name: "desk" } }] },
    projects: { list: () => projects.map((id) => ({ id })) },
    settings: {
      hostedRunner: () => setting,
      setHostedRunner: (next: typeof setting) => (setting = next),
      t3Token: () => t3Token,
      update: (input: { t3Token?: string | null }) => {
        if (input.t3Token !== undefined && input.t3Token !== t3Token) {
          t3Token = input.t3Token;
          t3Access = null;
        }
      },
      t3Access: () => t3Access,
      setT3Access: (next: typeof t3Access) => (t3Access = next),
      get: () => ({ machineName: "laptop" }),
    },
  } as unknown as Services;
}

/** A hosted runner over stub services, started, with `runs` in flight. */
async function stubbed(board: Services, runner: Services, runs = 0) {
  const hosted = createHostedRunner({
    board: { homeDir: mkdtempSync(join(tmpdir(), `${BRAND.id}-route-`)) } as Config,
    boardInstanceIds: () => ["00000000-0000-4000-8000-000000000000"],
    boardServices: () => board,
    start: () =>
      Promise.resolve({
        url: "http://127.0.0.1:1",
        port: 1,
        ctx: {
          services: runner,
          instanceId: "x",
          integrations: { runnerHost: { workInFlight: () => runs, machineWorkInFlight: () => runs } },
        },
        close: () => Promise.resolve(),
      } as unknown as HostedServer),
    changed: () => {},
    log: { info: () => {}, warn: () => {} },
  });
  await hosted.start();
  return hosted;
}

describe("which board a call belongs to", () => {
  const none: CallNames = { tasks: [], paths: [], projectIds: [] };

  it("follows each row of the routing table", async () => {
    const board = stubServices(
      [
        { id: "b1", number: 1, title: "Mine" },
        { id: "b9", number: 9, title: "Mine too" },
      ],
      ["pb"],
    );
    const runner = stubServices(
      [
        { id: "r1", number: 1, title: "Theirs", role: "held" },
        { id: "r5", number: 5, title: "Theirs too", role: "held" },
        { id: "e9", number: 9, title: "Their epic", role: "reference" },
        { id: "e3", number: 3, title: "Another epic", role: "reference" },
      ],
      ["pr"],
    );
    const hosted = await stubbed(board, runner);
    const to = (names: Partial<typeof none>) => hosted.route({ ...none, ...names }, [board]).to;

    expect(to({ tasks: ["r5"] })).toBe("runner");
    expect(to({ tasks: ["#5"] })).toBe("runner");
    expect(to({ tasks: ["#3"] })).toBe("runner");
    expect(to({ tasks: ["b1"] })).toBe("board");
    expect(to({ tasks: ["#404"] })).toBe("board");
    expect(to({})).toBe("board");
    expect(to({ projectIds: ["pr"] })).toBe("runner");
    expect(to({ projectIds: ["pb"] })).toBe("board");
    // A number on both, whether the runner holds its task or only refers to it.
    const held = hosted.route({ ...none, tasks: ["#1"] }, [board]);
    expect(held).toMatchObject({ to: "ambiguous" });
    expect(held.to === "ambiguous" && held.message).toContain("which this machine holds for desk (id r1)");
    const referred = hosted.route({ ...none, tasks: ["#9"] }, [board]);
    expect(referred.to === "ambiguous" && referred.message).toContain(
      "which a task this machine holds for it refers to",
    );
    expect(to({ tasks: ["b1", "r5"] })).toBe("ambiguous");

    // With several boards here, a task or project of any of them is none of the runner's.
    const second = stubServices([{ id: "s5", number: 5, title: "Second" }], ["ps"]);
    const among = (names: Partial<typeof none>) => hosted.route({ ...none, ...names }, [board, second]);
    expect(among({ tasks: ["s5"] }).to).toBe("board");
    expect(among({ projectIds: ["ps"] }).to).toBe("board");
    const onSecond = among({ tasks: ["#5"] });
    expect(onSecond.to === "ambiguous" && onSecond.message).toContain('"Second" on this board (id s5)');
  });

  it("asks before ending runs in flight, and goes ahead when told to", async () => {
    const board = stubServices([]);
    const hosted = await stubbed(board, stubServices([]), 2);
    await expect(hosted.configure({ enabled: false })).rejects.toThrow(/2 runs for desk are going here/);
    await expect(hosted.configure({ bind: "private" })).rejects.toThrow(/restarting the runner ends them/);
    expect(hosted.running()).toBe(true);
    expect(board.settings.hostedRunner()).toEqual({ enabled: true, bind: "loopback" });
    expect((await hosted.configure({ enabled: false, force: true })).state).toBe("off");
  });

  it("copies what the board's T3 connection allows with its token", async () => {
    const board = stubServices([]);
    const runner = stubServices([]);
    board.settings.update({ t3Token: "first" });
    board.settings.setT3Access("read-only");
    const hosted = await stubbed(board, runner);
    expect(runner.settings.t3Access()).toBe("read-only");
    board.settings.update({ t3Token: "second" });
    board.settings.setT3Access("operate");
    hosted.syncT3Token();
    expect(runner.settings.t3Token()).toBe("second");
    expect(runner.settings.t3Access()).toBe("operate");
  });
});

describe("Use this computer: joining the runner this machine has", () => {
  const boardId = "8d7c2b6e-4a1f-4c3e-9b2d-1e0f9a8b7c6d";
  const runnerServices = () =>
    ({
      settings: { get: () => ({ machineName: "bridge" }), t3Token: () => null, t3Access: () => null },
      fleetAuth: { pairings: () => [] },
      workingCopies: { heldIds: () => [] },
    }) as unknown as Services;
  const server = (homeDir: string): HostedServer =>
    ({
      url: "http://127.0.0.1:1",
      port: 1,
      homeDir,
      ctx: {
        services: runnerServices(),
        instanceId: "3f0c7c1e-5f43-4b8e-9d1a-2f4f7d1b9a10",
        config: { bind: "loopback" },
        integrations: { runnerHost: { workInFlight: () => 0, machineWorkInFlight: () => 0 } },
      },
      close: () => Promise.resolve(),
    }) as unknown as HostedServer;
  const joined = (url: string, { machine }: { machine: { instanceId: string; name: string } }) => {
    expect(machine).toEqual({ instanceId: "3f0c7c1e-5f43-4b8e-9d1a-2f4f7d1b9a10", name: "bridge" });
    expect(url).toBe("https://cortex.example.com");
    return Promise.resolve({
      token: "dev1.secret",
      board: { id: BRAND.id, instanceId: boardId, name: "Cortex" },
      name: "bridge",
      protocolVersion: 1,
    });
  };

  it("joins the service's runner where it runs, and leaves the board's own switch alone", async () => {
    const home = mkdtempSync(join(tmpdir(), `${BRAND.id}-service-runner-`));
    dirs.push(home);
    const board = stubServices([]);
    board.settings.setHostedRunner({ enabled: false, bind: "loopback" });
    let started = 0;
    const hosted = createHostedRunner({
      board: { homeDir: mkdtempSync(join(tmpdir(), `${BRAND.id}-route-`)) } as Config,
      boardInstanceIds: () => [],
      boardServices: () => board,
      start: () => {
        started += 1;
        return Promise.reject(new Error("the service runs it"));
      },
      changed: () => {},
      serviceRunner: () => server(home),
      joinBoard: joined,
      log: { info: () => {}, warn: () => {} },
    });
    const status = await hosted.join({ url: "https://cortex.example.com", code: "K7P4-9QXM" });
    expect(status).toMatchObject({ service: true, board: { name: "Cortex", instanceId: boardId } });
    expect(started).toBe(0);
    expect(board.settings.hostedRunner()).toEqual({ enabled: false, bind: "loopback" });
    // In the service runner's data dir, where it looks every 2 seconds, and still there after a restart.
    expect(createConnectionFile(home).read()).toMatchObject({
      url: "https://cortex.example.com",
      token: "dev1.secret",
      board: { name: "Cortex" },
    });
  });

  it("switches the app's own runner on and keeps it on, so it comes back with the app", async () => {
    const boardHome = mkdtempSync(join(tmpdir(), `${BRAND.id}-route-`));
    dirs.push(boardHome);
    const board = stubServices([]);
    board.settings.setHostedRunner({ enabled: false, bind: "loopback" });
    const hosted = createHostedRunner({
      board: { homeDir: boardHome } as Config,
      boardInstanceIds: () => [],
      boardServices: () => board,
      start: (config) => Promise.resolve(server(config.homeDir)),
      changed: () => {},
      joinBoard: joined,
      log: { info: () => {}, warn: () => {} },
    });
    const status = await hosted.join({ url: "https://cortex.example.com", code: "K7P4-9QXM" });
    expect(status).toMatchObject({ service: false, state: "running", board: { name: "Cortex" } });
    expect(board.settings.hostedRunner()).toEqual({ enabled: true, bind: "loopback" });
    expect(createConnectionFile(join(boardHome, "runner")).read()?.board.name).toBe("Cortex");
  });
});
