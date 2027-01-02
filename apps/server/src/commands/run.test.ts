import { renameSync } from "node:fs";
import {
  ACTIVE_COMMAND_LIMITS,
  BRAND_REPOSITORY,
  CLI_KEY_PATH,
  commandAnswerPath,
  commandRunPath,
  COMMAND_ASK_MS,
  COMMANDS_PATH,
  SESSION_PATH,
  type CommandReply,
  type CommandRun,
  type DeviceKind,
  releaseNotesUrl,
  SERVER_CHECKSUMS,
  type SessionInfo,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CortexUpdateHere } from "../server.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { asOwner } from "../test/signIn.ts";
import { LOCAL_SIGN_IN } from "../test/serverConfig.ts";
import { DISK_TEST_TIMEOUT, SERVER_WAIT } from "../test/timeouts.ts";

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

  it("saves an automation on the board that has its projects, and one that names nothing on the default board", async () => {
    const s = await start();
    const home = await s.add("Home");
    const on = (id: string) => s.host.contexts().find((ctx) => ctx.server?.boardId === id)!.services;
    const main = s.host.defaultId();
    on(main).projects.create({ title: "App", repository: "github.com/acme/app" });
    on(home.id).projects.create({ title: "Shop", repository: "github.com/acme/shop" });
    const agent = as(s, keyOf(s, "agent", "client").token);
    const draft = async (name: string, projects?: string[], board?: string) => {
      const automation = {
        name,
        trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 24 } },
        action: { kind: "script", language: "node", body: "console.log('done')" },
      };
      const { body } = await agent(COMMANDS_PATH, {
        command: "automations draft",
        args: { automation, ...(projects ? { projects } : {}) },
        ...(board ? { board } : {}),
      });
      return body.run?.error ?? body.error?.message ?? body.run?.board?.id;
    };
    expect(await draft("One", ["Shop"])).toBe(home.id);
    expect(await draft("Two", ["github.com/acme/app"])).toBe(main);
    expect(await draft("Three")).toBe(main);
    expect(await draft("Four", ["Shop", "App"])).toContain("No project");
    on(main).projects.create({ title: "Shop", repository: "github.com/acme/other" });
    expect(await draft("Five", ["Shop"])).toContain("Name the board with --board");
    expect(await draft("Five", ["Shop"], "Home")).toBe(home.id);

    const target = "skill:aboard-review";
    const shown = await agent(COMMANDS_PATH, { command: "suggestions show", args: { target } });
    const { prompt } = shown.body.result!.data as { prompt: { text: string; hash: string } };
    const args = { target, baseHash: prompt.hash, proposed: `${prompt.text}\nBe brief.\n`, rationale: "It rambles" };
    const written = await agent(COMMANDS_PATH, { command: "suggestions write", args });
    expect(written.body.run).toMatchObject({ state: "done", board: { id: main } });
    // Anything else that names no board is asked for it still.
    const project = { command: "projects add", args: { title: "New" } };
    expect((await agent(COMMANDS_PATH, project)).body.error?.message).toContain("which board it is for");
  });

  it("keeps and says no login that came in a repository's URL, whether it worked or not", async () => {
    const s = await start();
    servicesOf(s).projects.create({ title: "App", repository: "github.com/acme/app" });
    const cli = as(s, keyOf(s).token);
    const url = (name: string) => `https://me:t0ken@github.com/acme/${name}`;
    const automation = {
      name: "Tidy",
      trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 24 } },
      action: { kind: "script", language: "node", body: "console.log('done')" },
    };
    const said: string[] = [];
    // As an older command line sends them, or something that is none.
    for (const [command, args, state] of [
      ["projects add", { repository: url("new") }, "done"],
      ["tasks add", { title: "One", projectId: url("app") }, "done"],
      ["tasks edit", { task: "1", moveToProjectId: url("new") }, "done"],
      ["tasks note", { task: "1", text: `It was cloned from ${url("app")}` }, "done"],
      ["automations draft", { automation, projects: [url("app")] }, "done"],
      ["automations draft", { automation: { ...automation, name: "Sweep" }, projects: [url("gone")] }, "failed"],
      ["tasks add", { title: "Two", projectId: url("gone") }, undefined],
    ] as const) {
      const { body } = await cli(COMMANDS_PATH, { command, args });
      expect({ command, state: body.run?.state, error: body.run?.error }).toMatchObject({ command, state });
      said.push(JSON.stringify([body.run, body.error]));
    }
    said.push(JSON.stringify((await cli(COMMANDS_PATH, { command: "history" })).body));
    expect(said.at(-1)).toContain("https://github.com/acme/gone");
    for (const text of said) expect(text).not.toContain("t0ken");
    // What was written on the task is the user's own text.
    const { events } = servicesOf(s).tasks.detail(servicesOf(s).tasks.summaries({})[0]!.id);
    expect(JSON.stringify(events)).toContain("t0ken");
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

  it("runs the owner's at once, and holds an agent's, or what can't be taken back, for a page's yes", async () => {
    const s = await start();
    const cli = as(s, keyOf(s).token);
    const agent = as(s, keyOf(s, "agent", "client").token);
    const made = await cli(COMMANDS_PATH, { command: "boards create", args: { name: "Home" } });
    expect(made.body).toMatchObject({ run: { state: "done", by: { agent: false, name: "laptop" } } });

    // An agent under the owner's own key is an agent too.
    const archive = { command: "boards archive", args: { board: "home" } };
    const asked = await cli(COMMANDS_PATH, { ...archive, agent: "claude-code" });
    expect(asked.body).toMatchObject({
      run: {
        state: "waiting",
        by: { agent: true, name: "claude-code on laptop" },
        question: { title: "Archive the board “Home”?" },
      },
      result: null,
    });
    const { id } = asked.body.run!;
    // Not with a key, an agent's credential, or a program on this computer, which is no page.
    for (const [who, call] of Object.entries({ cli, agent, program: as(s, null) })) {
      expect({ who, status: (await call(commandAnswerPath(id), { yes: true })).status }).toEqual({ who, status: 403 });
    }
    expect(await names(s)).toContain("Home open");
    // Renamed meanwhile: the yes is for the board it was asked about.
    await cli(COMMANDS_PATH, { command: "boards rename", args: { board: "Home", name: "House" } });
    expect(await answer(s, id, true)).toMatchObject({ answeredBy: "This computer" });
    await ended(s, cli, id);
    expect(await names(s)).toContain("House archived");

    const gone = (await cli(COMMANDS_PATH, { command: "boards delete", args: { board: "House" } })).body.run!;
    expect(gone.state).toBe("waiting");
    expect(await answer(s, gone.id, false)).toMatchObject({ state: "refused" });
    await expect(answer(s, gone.id, true)).rejects.toThrow("was answered already");
    expect(await names(s)).toContain("House archived");
    expect(s.host.commands.waiting()).toEqual([]);
  });

  it("opens nothing but commands with a key, each caller seeing its own, until it signs out", async () => {
    const s = await start();
    const cli = as(s, keyOf(s).token);
    const one = as(s, keyOf(s, "one", "client").token);
    const two = as(s, keyOf(s, "two", "client").token);
    for (const path of ["/api/board", "/api/boards", "/api/devices", "/api/settings", "/mcp"]) {
      expect({ path, status: (await cli(path)).status }).toEqual({ path, status: 403 });
    }
    expect((await cli("/api/tasks", {})).status).toBe(403);
    expect((await cli(SESSION_PATH)).body).toMatchObject({ device: { kind: "cli" }, owner: false, commandAsks: [] });
    // Nor may a page run one here, as it may be one that can't manage Cortex. A program on the owner's own computer is
    // the owner there (ADR 0041).
    expect((await s.request(COMMANDS_PATH, { method: "POST", json: { command: "sail pause" } })).status).toBe(403);
    const local = await as(s, null)(COMMANDS_PATH, { command: "whoami" });
    expect(local.body.result?.data).toMatchObject({ agent: false, name: "This computer", device: null });

    await cli(COMMANDS_PATH, { command: "boards create", args: { name: "Private" } });
    await one(COMMANDS_PATH, { command: "sail pause" });
    await one(COMMANDS_PATH, { command: "sail resume" });
    const listed = async (who: typeof cli, command: string, more: object = {}) => {
      const { body } = await who(COMMANDS_PATH, { command, ...more });
      const data = body.result!.data as { runs?: CommandRun[]; requests?: CommandRun[] };
      return (data.runs ?? data.requests)!.map((r) => `${r.command} by ${r.by.name}`);
    };
    expect(await listed(cli, "history")).toEqual([
      "sail resume by one",
      "sail pause by one",
      "boards create by laptop",
    ]);
    expect(await listed(cli, "requests list")).toEqual(["sail resume by one"]);
    expect(await listed(one, "history")).toEqual(["sail resume by one", "sail pause by one"]);
    for (const command of ["history", "requests list"]) expect(await listed(two, command)).toEqual([]);
    const waiting = (await two(COMMANDS_PATH, { command: "status" })).body.result!.data;
    expect(waiting).toMatchObject({ requests: 0 });
    // An agent under the owner's own key doesn't read what the owner ran with it.
    expect(await listed(cli, "history", { agent: "codex" })).toEqual([]);

    expect((await cli(CLI_KEY_PATH, undefined, "DELETE")).status).toBe(204);
    expect((await cli(COMMANDS_PATH, { command: "whoami" })).status).toBe(401);
  });

  it("approves each task the yes still fits, with how it may merge in the question", async () => {
    const s = await start();
    const services = servicesOf(s);
    services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const cli = as(s, keyOf(s).token);
    const titles = ["Alone", "In the epic", "Unasked", "Changed", "Gone"];
    for (const title of titles) {
      await cli(COMMANDS_PATH, { command: "tasks add", args: { title, projectId: "App" } });
    }
    const idOf = (title: string) => services.tasks.summaries({}).find((t) => t.title === title)!.id;
    const ids = titles.map(idOf);
    await cli(COMMANDS_PATH, { command: "tasks edit", args: { task: "3", checkWithUser: "never" } });
    await cli(COMMANDS_PATH, { command: "epics create", args: { title: "Checkout", tasks: ["2"], projectId: "App" } });
    services.tasks.setDelivery(idOf("Checkout"), "integration", "epic/6-checkout", "user");

    const ask = async (...tasks: string[]) =>
      (await cli(COMMANDS_PATH, { command: "tasks approve", args: { tasks } })).body.run!;
    const [none, some] = [await ask("4", "5"), await ask("1", "2", "3", "4", "5")];
    expect(none.question!.body).not.toContain("merge");
    expect(some.question!.body).toContain("may merge without you");
    expect(some.question!.facts.map((f) => /may merge.*/.exec(f.value)?.[0])).toEqual([
      undefined,
      "may merge into its epic's branch without you",
      "may merge without you",
      undefined,
      undefined,
    ]);
    services.tasks.update(ids[3]!, { description: "And more" }, "claude-code");
    asOwner(() => services.tasks.delete([ids[4]!], {}, "user"));

    await answer(s, none.id, true);
    const refused = await ended(s, cli, none.id);
    expect(refused).toMatchObject({ run: { state: "failed" }, result: null });
    expect(refused.run!.error).toMatch(/^#4 is not approved: .*changed since.*\n#5 is not approved: /);

    await answer(s, some.id, true);
    const mixed = await ended(s, cli, some.id);
    expect(mixed.run).toMatchObject({ state: "done", error: null });
    expect(mixed.result!.text.split("\n").map((line) => /^(#\d is not approved|Approved #\d)/.exec(line)?.[0])).toEqual(
      ["Approved #1", "Approved #2", "Approved #3", "#4 is not approved", "#5 is not approved"],
    );
    expect(ids.slice(0, 4).map((id) => services.tasks.summary(id).gate?.needed)).toEqual([false, false, false, true]);
  });

  it("keeps what waits over a restart, for the key that asked while it lasts, and for an hour", async () => {
    const before = await start();
    const keys = ["kept", "ended", "late"].map((name) => keyOf(before, name, "client"));
    const pending: string[] = [];
    await as(before, keys[0]!.token)(COMMANDS_PATH, { command: "sail pause" });
    for (const { token } of keys) {
      pending.push((await as(before, token)(COMMANDS_PATH, { command: "sail resume" })).body.run!.id);
    }
    const s = await before.restart();
    expect(s.host.commands.waiting().map((r) => r.id)).toEqual(pending);
    const [kept, revoked, late] = pending as [string, string, string];

    servicesOf(s).devices.revoke(keys[1]!.device.id);
    await expect(answer(s, revoked, true)).rejects.toThrow("was ended since");
    expect(servicesOf(s).sail.status().paused).toBe(true);
    await answer(s, kept, true);
    await ended(s, as(s, keys[0]!.token), kept);
    expect(servicesOf(s).sail.status().paused).toBe(false);

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + COMMAND_ASK_MS + 1000 });
    await expect(answer(s, late, true)).rejects.toThrow("ran out already");
  });
});

/** How a request ended, once it did. */
const ended = (s: BoardsServer, who: ReturnType<typeof as>, id: string) =>
  vi.waitFor(async () => {
    const { body } = await who(commandRunPath(id));
    expect(body.run?.state).toMatch(/done|failed/);
    return body;
  }, SERVER_WAIT);

describe("what a command does", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("updates Cortex to the version the yes was for", async () => {
    const release = {
      tag_name: "v1.6.0",
      published_at: "2026-11-01T10:00:00Z",
      html_url: releaseNotesUrl(BRAND_REPOSITORY!, "1.6.0"),
      assets: [{ name: SERVER_CHECKSUMS }],
    };
    const building = { ...release, tag_name: "v1.7.0", assets: [] };
    const apply = vi.fn<(version: string) => Promise<void>>(() => Promise.resolve());
    const update = {
      install: { nameOf: (version: string) => version, fetch: () => Promise.resolve() },
      shortOfRoom: () => [],
      outcome: () => null,
      told: () => {},
      keep: () => {},
      apply,
    } as unknown as CortexUpdateHere;
    const s = await boardsServer(
      {
        signIn: LOCAL_SIGN_IN,
        startedBy: "docker",
        pollers: true,
        image: { version: "1.4.0", level: 1, volume: true },
      },
      { updateFetch: () => Promise.resolve(Response.json([building, release])), appVersion: "1.5.0" },
      { runner: () => null, update },
    );
    await s.json("/api/settings", { method: "PATCH", json: { checkForUpdates: false } });
    await s.json("/api/settings", { method: "PATCH", json: { checkForUpdates: true } });
    const agent = as(s, keyOf(s, "agent", "client").token);
    const { text } = (await agent(COMMANDS_PATH, { command: "cortex version" })).body.result!;
    expect(text).toMatch(/v1\.6\.0 is out, released [^]*v1\.7\.0 is out, but its files aren't all there yet/);
    const other = await agent(COMMANDS_PATH, { command: "cortex update", args: { version: "1.5.5" } });
    expect(other.body.error?.message).toContain("v1.5.5 isn't on offer");
    const { run } = (await agent(COMMANDS_PATH, { command: "cortex update" })).body;
    expect(run!.question!.title).toBe("Update Cortex to v1.6.0?");
    expect(apply).not.toHaveBeenCalled();
    await answer(s, run!.id, true);
    expect((await ended(s, agent, run!.id)).run?.state).toBe("done");
    await vi.waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith("1.6.0"), SERVER_WAIT);
  });

  it("asks which board when a name is also another one's address", async () => {
    const s = await start();
    const cli = as(s, keyOf(s).token);
    await s.add("Home!");
    const read = async (args: Record<string, unknown>, command = "boards show") =>
      (await cli(COMMANDS_PATH, { command, args })).body;
    expect((await read({ board: "home" })).result?.data).toMatchObject({ name: "Home!" });
    const home = await s.add("Home");
    for (const command of ["boards show", "boards archive"]) {
      const { error } = await read({ board: "home" }, command);
      expect(error).toMatchObject({ code: "CONFLICT", message: expect.stringContaining(home.id) });
    }
    expect((await read({ board: home.id })).result?.data).toMatchObject({ name: "Home" });
    expect(await names(s)).toEqual(expect.arrayContaining(["Home! open", "Home open"]));
  });

  it("lets no more wait than there may be, however many are asked at once", async () => {
    const s = await start();
    const agent = as(s, keyOf(s, "agent", "client").token);
    await agent(COMMANDS_PATH, { command: "sail pause" });
    const { waitingPerDevice } = ACTIVE_COMMAND_LIMITS;
    const all = await Promise.all(
      Array.from({ length: waitingPerDevice + 5 }, () => agent(COMMANDS_PATH, { command: "sail resume" })),
    );
    expect(all.filter(({ body }) => body.run?.state === "waiting")).toHaveLength(waitingPerDevice);
    expect(all.filter(({ body }) => body.error?.message.includes("Too many commands wait"))).toHaveLength(5);
    expect(s.host.commands.waiting()).toHaveLength(waitingPerDevice);
  });
});

describe("a server whose first board can't be opened", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("runs the commands that say why and get it back, takes the yes, and ends a key", async () => {
    const first = await start();
    const { token } = keyOf(first);
    const other = keyOf(first, "agent", "client").token;
    const leaving = keyOf(first, "old laptop").token;
    await first.add("Side");
    const { dbPath } = first.config;
    await first.stop();
    renameSync(dbPath, `${dbPath}.away`);
    const s = await boardsServer(first.config, { log: { warn: () => {}, info: () => {} } });
    const cli = as(s, token);
    const main = (await s.list()).find((b) => b.state === "failed")!;
    const there = `/b/${main.id}`;
    for (const at of ["", there]) {
      for (const command of ["whoami", "status", "boards list", "logs", "history"]) {
        const { body } = await cli(`${at}${COMMANDS_PATH}`, { command });
        expect({ at, command, error: body.error, text: body.result?.text }).toEqual({
          at,
          command,
          text: expect.any(String),
        });
      }
    }
    expect((await cli(COMMANDS_PATH, { command: "status" })).body.result?.text).toContain("Main can't be opened");

    const agent = as(s, other);
    const { run } = (await agent(COMMANDS_PATH, { command: "boards restore", args: { board: "main" } })).body;
    // A key ends at the broken board's address too.
    const ending = as(s, leaving);
    expect((await ending(`${there}${CLI_KEY_PATH}`, undefined, "DELETE")).status).toBe(204);
    expect((await ending(COMMANDS_PATH, { command: "whoami" })).status).toBe(401);
    // The page of the board that is broken shows what waits, and answers it.
    expect((await s.json<SessionInfo>(`${there}${SESSION_PATH}`)).commandAsks).toMatchObject([{ id: run!.id }]);
    renameSync(`${dbPath}.away`, dbPath);
    await s.json(`${there}${commandAnswerPath(run!.id)}`, { method: "POST", json: { yes: true } });
    expect((await ended(s, agent, run!.id)).result?.text).toContain("Main runs again.");
    expect(await names(s)).toEqual(["Main open", "Side open"]);
  });
});
