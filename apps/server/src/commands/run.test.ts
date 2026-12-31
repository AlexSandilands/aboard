import { rmSync } from "node:fs";
import {
  CLI_KEY_PATH,
  commandAnswerPath,
  commandRunPath,
  COMMAND_ASK_MS,
  COMMANDS_PATH,
  SESSION_PATH,
  type CommandReply,
  type CommandRun,
  type DeviceKind,
  type SessionInfo,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { LOCAL_SIGN_IN } from "../test/serverConfig.ts";

afterEach(async () => {
  vi.useRealTimers();
  await stopServers();
});

/** A computer's Cortex: its pages are the owner, and a key is what another computer's command line has. */
const start = () => boardsServer({ signIn: LOCAL_SIGN_IN });

const servicesOf = (s: BoardsServer) => s.host.contexts()[0]!.services;

const keyOf = (s: BoardsServer, name = "laptop", kind: DeviceKind = "cli") => servicesOf(s).devices.add({ kind, name });

/** A call as a command line sends it: with its key, and nothing of a browser's. */
const as =
  (s: BoardsServer, token: string | null) =>
  async (path: string, json?: unknown, method = json === undefined ? "GET" : "POST") => {
    const res = await fetch(`${s.server.url}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(json === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
    const body = res.status === 204 ? null : await res.json();
    return { status: res.status, body: body as CommandReply & { error?: { code: string; message: string } } };
  };

const answer = (s: BoardsServer, id: string, yes: boolean) =>
  s.json<CommandRun>(commandAnswerPath(id), { method: "POST", json: { yes } });

const names = async (s: BoardsServer) => (await s.list()).map((b) => `${b.name} ${b.state}`);

describe("a command from a computer's command line", () => {
  it("answers one that only reads, and keeps nothing of it", async () => {
    const s = await start();
    const cli = as(s, keyOf(s).token);
    const { status, body } = await cli(COMMANDS_PATH, { command: "boards list" });
    expect(status).toBe(200);
    expect(body.run).toBeNull();
    expect(body.result?.text).toContain("open");
    expect(body.result?.data).toMatchObject({ boards: [{ isDefault: true }] });
    expect((await cli(COMMANDS_PATH, { command: "history" })).body.result?.data).toEqual({ runs: [] });
  });

  it("runs the owner's at once, and has an agent's wait for the yes", async () => {
    const s = await start();
    const key = keyOf(s);
    const cli = as(s, key.token);
    const made = await cli(COMMANDS_PATH, { command: "boards create", args: { name: "Home" } });
    expect(made.body).toMatchObject({ run: { state: "done", by: { agent: false, name: "laptop" } } });

    const asked = await cli(COMMANDS_PATH, {
      command: "boards archive",
      args: { board: "home" },
      agent: "claude-code",
    });
    expect(asked.body).toMatchObject({
      run: {
        state: "waiting",
        by: { agent: true, name: "claude-code on laptop" },
        args: { board: "home" },
        question: { title: "Archive the board “Home”?" },
      },
      result: null,
    });
    expect(await names(s)).toContain("Home open");

    const { id } = asked.body.run!;
    // Renamed meanwhile: the yes is for the board it was asked about.
    await cli(COMMANDS_PATH, { command: "boards rename", args: { board: "Home", name: "House" } });
    const following = cli(`${commandRunPath(id)}?wait=20&agent=claude-code`);
    expect(await answer(s, id, true)).toMatchObject({ answeredBy: "This computer" });
    await following;
    await vi.waitFor(async () => expect((await cli(commandRunPath(id))).body.run?.state).toBe("done"));
    expect((await cli(commandRunPath(id))).body.result?.text).toContain("Archived House");
    expect(await names(s)).toContain("House archived");
    expect(s.host.commands.waiting()).toEqual([]);
  });

  it("has the owner's own wait too, when it can't be taken back", async () => {
    const s = await start();
    const cli = as(s, keyOf(s).token);
    const board = await s.add("Old");
    const early = await cli(COMMANDS_PATH, { command: "boards delete", args: { board: "Old" } });
    expect(early.body.error?.message).toContain("Archive it first");
    await cli(COMMANDS_PATH, { command: "boards archive", args: { board: "Old" } });
    const asked = await cli(COMMANDS_PATH, { command: "boards delete", args: { board: "Old" } });
    expect(asked.body.run?.state).toBe("waiting");
    expect(await answer(s, asked.body.run!.id, false)).toMatchObject({ state: "refused" });
    expect((await s.list()).some((b) => b.id === board.id)).toBe(true);
    await expect(answer(s, asked.body.run!.id, true)).rejects.toThrow("was answered already");
  });

  it("lets nobody but the owner at a browser say yes", async () => {
    const s = await start();
    const cli = as(s, keyOf(s).token);
    const agent = as(s, keyOf(s, "agent", "client").token);
    const asked = await cli(COMMANDS_PATH, { command: "sail pause" });
    expect(asked.body.run?.state).toBe("done");
    const resume = await agent(COMMANDS_PATH, { command: "sail resume" });
    const { id } = resume.body.run!;
    // Not with a key, an agent's credential, or a program on this computer, which is no page.
    for (const who of [cli, agent, as(s, null)]) {
      expect((await who(commandAnswerPath(id), { yes: true })).status).toBe(403);
    }
    expect(servicesOf(s).sail.status().paused).toBe(true);
    await answer(s, id, true);
    await vi.waitFor(() => expect(servicesOf(s).sail.status().paused).toBe(false));
  });

  it("opens nothing else with the key, and ends it on sign-out", async () => {
    const s = await start();
    const cli = as(s, keyOf(s).token);
    for (const path of ["/api/board", "/api/boards", "/api/devices", "/api/settings", "/mcp"]) {
      expect({ path, status: (await cli(path)).status }).toEqual({ path, status: 403 });
    }
    expect((await cli("/api/tasks", {})).status).toBe(403);
    expect((await cli(SESSION_PATH)).body).toMatchObject({ device: { kind: "cli" }, owner: false, commandAsks: [] });
    expect((await cli(CLI_KEY_PATH, undefined, "DELETE")).status).toBe(204);
    expect((await cli(COMMANDS_PATH, { command: "whoami" })).status).toBe(401);
  });

  it("refuses a page, so that one that can't manage Cortex gets nothing through here", async () => {
    const s = await start();
    expect((await s.request(COMMANDS_PATH, { method: "POST", json: { command: "sail pause" } })).status).toBe(403);
    // A program on the owner's own computer is the owner there (ADR 0041).
    const local = await as(s, null)(COMMANDS_PATH, { command: "whoami" });
    expect(local.body.result?.data).toMatchObject({ agent: false, name: "This computer", device: null });
  });

  it("shows who waits to pages that can answer, and an agent only its own", async () => {
    const s = await start();
    const one = as(s, keyOf(s, "one", "client").token);
    const two = as(s, keyOf(s, "two", "client").token);
    await one(COMMANDS_PATH, { command: "sail pause" });
    const { run } = (await one(COMMANDS_PATH, { command: "sail resume" })).body;
    const session = await s.json<SessionInfo>(SESSION_PATH);
    expect(session.commandAsks).toMatchObject([{ id: run!.id, question: { yes: "Resume Sail" } }]);
    expect((await two(commandRunPath(run!.id))).status).toBe(404);
    const cancel = { command: "requests cancel", args: { id: run!.id } };
    expect((await two(COMMANDS_PATH, cancel)).status).toBe(404);
    expect((await one(COMMANDS_PATH, cancel)).body.result?.text).toContain("sail resume");
    expect((await one(commandRunPath(run!.id))).body.run?.state).toBe("cancelled");
  });

  it("lists the owner every command, and an agent only what agents ran with its credential", async () => {
    const s = await start();
    const key = keyOf(s);
    const cli = as(s, key.token);
    const one = as(s, keyOf(s, "one", "client").token);
    const two = as(s, keyOf(s, "two", "client").token);
    const listed = async (who: typeof cli, command: string, more: object = {}) => {
      const { body } = await who(COMMANDS_PATH, { command, ...more });
      const data = body.result!.data as { runs?: CommandRun[]; requests?: CommandRun[] };
      return (data.runs ?? data.requests)!.map((r) => `${r.command} by ${r.by.name}`);
    };
    const waiting = async (who: typeof cli) =>
      ((await who(COMMANDS_PATH, { command: "status" })).body.result!.data as { requests: number }).requests;

    await cli(COMMANDS_PATH, { command: "boards create", args: { name: "Private" } });
    await one(COMMANDS_PATH, { command: "sail pause" });
    const gone = (await one(COMMANDS_PATH, { command: "sail resume" })).body.run!;
    await answer(s, gone.id, false);
    await one(COMMANDS_PATH, { command: "sail resume" });

    expect(await listed(cli, "history")).toHaveLength(4);
    expect(await listed(cli, "requests list")).toEqual(["sail resume by one"]);
    expect(await waiting(cli)).toBe(1);
    // The limit counts what the caller may see.
    expect(await listed(one, "history", { args: { limit: 3 } })).toEqual([
      "sail resume by one",
      "sail resume by one",
      "sail pause by one",
    ]);
    expect(await listed(one, "requests list", { args: { all: true } })).toHaveLength(2);
    for (const command of ["history", "requests list"]) expect(await listed(two, command)).toEqual([]);
    expect(await listed(two, "requests list", { args: { all: true } })).toEqual([]);
    expect(await waiting(two)).toBe(0);
    // An agent under the owner's own key doesn't read what the owner ran with it.
    expect(await listed(cli, "history", { agent: "codex" })).toEqual([]);
  });

  it("refuses at once to archive the only board that runs", async () => {
    const s = await start();
    const { body } = await as(s, keyOf(s, "agent", "client").token)(COMMANDS_PATH, {
      command: "boards archive",
      args: { board: "main" },
    });
    expect(body.error?.message).toContain("the only board that runs");
    expect(s.host.commands.waiting()).toEqual([]);
  });

  it("refuses at once to delete the only board that isn't archived", async () => {
    const first = await start();
    const broken = await first.add("Broken");
    const { token } = keyOf(first);
    await first.stop();
    rmSync(broken.folder, { recursive: true });
    const quiet = { log: { warn: () => {}, info: () => {} } };
    const s = await boardsServer(first.config, quiet);
    const main = s.host.defaultId();
    // As a move of the server does, which archives the last one that opens too.
    await s.host.moving.leaveAll([main], { to: "http://cortex.test" }, () => {});
    s.host.moving.left(main, "http://cortex.test");
    const { body } = await as(s, token)(COMMANDS_PATH, { command: "boards delete", args: { board: "Broken" } });
    expect(body.error?.message).toContain("the only board that isn't archived");
  });

  it("names a task's images, and no address its key can't open", async () => {
    const s = await start();
    const { services } = s.host.contexts()[0]!;
    const project = services.projects.create({ title: "Shop" });
    const task = services.tasks.create({ projectId: project.id, title: "Sell" });
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const { id } = services.attachments.upload({ taskId: task.id, filename: "shop.png", mime: "image/png", bytes });
    services.tasks.update(task.id, { description: `![shop](attachment:${id})` }, "user");
    const { body } = await as(s, keyOf(s).token)(COMMANDS_PATH, {
      command: "tasks show",
      args: { task: String(task.number) },
    });
    expect(body.result?.text).toContain("- shop.png (");
    expect(body.result?.text).not.toContain("/api/attachments");
  });

  it("runs nothing for a key that was ended since, nor after an hour", async () => {
    const s = await start();
    const key = keyOf(s, "agent", "client");
    const agent = as(s, key.token);
    await agent(COMMANDS_PATH, { command: "sail pause" });
    const first = (await agent(COMMANDS_PATH, { command: "sail resume" })).body.run!;
    servicesOf(s).devices.revoke(key.device.id);
    await expect(answer(s, first.id, true)).rejects.toThrow("was ended since");

    const other = as(s, keyOf(s, "other", "client").token);
    const late = (await other(COMMANDS_PATH, { command: "sail resume" })).body.run!;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + COMMAND_ASK_MS + 1000 });
    await expect(answer(s, late.id, true)).rejects.toThrow("ran out already");
    expect(servicesOf(s).sail.status().paused).toBe(true);
  });

  it("keeps what waits over a restart", async () => {
    const s = await start();
    const { token } = keyOf(s, "agent", "client");
    await as(s, token)(COMMANDS_PATH, { command: "sail pause" });
    const { id } = (await as(s, token)(COMMANDS_PATH, { command: "sail resume" })).body.run!;
    const again = await s.restart();
    expect(again.host.commands.waiting().map((r) => r.id)).toEqual([id]);
    await answer(again, id, true);
    await vi.waitFor(async () => expect((await as(again, token)(commandRunPath(id))).body.run?.state).toBe("done"));
  });

  it("says what is wrong with a command", async () => {
    const s = await start();
    const cli = as(s, keyOf(s).token);
    const error = async (json: unknown) => (await cli(COMMANDS_PATH, json)).body.error?.message;
    expect(await error({ command: "boards burn" })).toContain("no command `boards burn`");
    expect(await error({ command: "login" })).toContain("no command");
    expect(await error({ command: "boards create" })).toContain("name");
    expect(await error({ command: "boards create", args: { name: "x", colour: 3 } })).toContain("colour");
    expect(await error({ command: "boards show", args: { board: "none" } })).toContain("none");
    expect(await error({ command: "sail limits", args: { max: "99" } })).toContain("from 1 to 10");
    expect(await error({ command: "backup boards" })).toContain("Settings → Backups");
  });

  it("answers every command that only reads", async () => {
    const s = await start();
    const cli = as(s, keyOf(s).token);
    for (const command of [
      "whoami",
      "status",
      "backup status",
      "sail status",
      "cortex version",
      "logs",
      "history",
      "requests list",
    ]) {
      const { body } = await cli(COMMANDS_PATH, { command });
      expect({ command, error: body.error, text: body.result?.text }).toEqual({ command, text: expect.any(String) });
    }
  });
});
