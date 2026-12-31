import { randomUUID } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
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

  it("says how to give the yes to an automation so that it is found, whichever of several boards has it", async () => {
    const s = await start();
    const automation = (name: string) => ({
      name,
      trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 24 } },
      action: { kind: "script", language: "node", body: "console.log('done')" },
    });
    const cli = as(s, keyOf(s).token);
    const drafted = async (name: string, projects?: string[]) => {
      const args = { automation: automation(name), ...(projects ? { projects } : {}) };
      const text = (await cli(COMMANDS_PATH, { command: "automations draft", args })).body.result!.text;
      return /`automations approve (\S+?)(?: --board (\S+))?` asks/.exec(text)!.slice(1);
    };
    // With one board there is nothing to choose.
    expect((await drafted("Alone"))[1]).toBeUndefined();
    const home = await s.add("Home");
    const on = (id: string) => s.host.contexts().find((ctx) => ctx.server?.boardId === id)!.services;
    on(home.id).projects.create({ title: "Shop", repository: "github.com/acme/shop" });
    for (const [name, id, projects] of [
      ["Tidy", s.host.defaultId()],
      ["Sweep", home.id, ["Shop"]],
    ] as const) {
      const [key, board] = await drafted(name, projects && [...projects]);
      const asked = await cli(COMMANDS_PATH, { command: "automations approve", args: { automation: key }, board });
      expect(asked.body.run).toMatchObject({ state: "waiting", board: { id } });
      await answer(s, asked.body.run!.id, true);
      await vi.waitFor(async () =>
        expect((await cli(commandRunPath(asked.body.run!.id))).body.run?.state).toBe("done"),
      );
      const made = on(id)
        .customAutomations.list()
        .find((c) => c.name === name)!;
      expect(on(id).automationRequests.get(made.id)).toBeNull();
    }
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

  it("answers a yes to tasks for each of them, and fails when none could be approved", async () => {
    const s = await start();
    const services = servicesOf(s);
    services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const cli = as(s, keyOf(s).token);
    const ids: string[] = [];
    const add = async (title: string) => {
      await cli(COMMANDS_PATH, { command: "tasks add", args: { title, projectId: "App" } });
      ids.push(services.tasks.summaries({}).find((t) => t.title === title)!.id);
    };
    for (const title of ["One", "Two", "Three", "Four"]) await add(title);
    const ask = async (...tasks: string[]) =>
      (await cli(COMMANDS_PATH, { command: "tasks approve", args: { tasks } })).body.run!.id;
    const ended = async (id: string) => {
      await answer(s, id, true);
      await vi.waitFor(async () => expect((await cli(commandRunPath(id))).body.run?.endedAt).not.toBeNull());
      return (await cli(commandRunPath(id))).body;
    };

    const [none, some] = [await ask("1", "2"), await ask("1", "2", "3", "4")];
    services.tasks.update(ids[0]!, { description: "And more" }, "claude-code");
    asOwner(() => services.tasks.delete([ids[1]!], {}, "user"));

    const refused = await ended(none);
    expect(refused).toMatchObject({ run: { state: "failed" }, result: null });
    expect(refused.run!.error).toMatch(/^#1 is not approved: .*changed since.*\n#2 is not approved: /);

    const mixed = await ended(some);
    expect(mixed.run).toMatchObject({ state: "done", error: null });
    expect(mixed.result!.text.split("\n").map((line) => line.slice(0, 18))).toEqual([
      "#1 is not approved",
      "#2 is not approved",
      expect.stringMatching(/^Approved #3/),
      expect.stringMatching(/^Approved #4/),
    ]);
    expect(services.tasks.summary(ids[0]!).gate?.needed).toBe(true);
    expect(services.tasks.summary(ids[2]!).gate?.needed).toBe(false);
  });

  it("asks for the yes to a task with how it may merge by itself, into its epic's branch too", async () => {
    const s = await start();
    const services = servicesOf(s);
    services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const cli = as(s, keyOf(s).token);
    for (const title of ["Alone", "In the epic", "Unasked"]) {
      await cli(COMMANDS_PATH, { command: "tasks add", args: { title, projectId: "App" } });
    }
    await cli(COMMANDS_PATH, { command: "tasks edit", args: { task: "3", checkWithUser: "never" } });
    await cli(COMMANDS_PATH, { command: "epics create", args: { title: "Checkout", tasks: ["2"], projectId: "App" } });
    const epic = services.tasks.summaries({}).find((t) => t.kind === "epic")!;
    services.tasks.setDelivery(epic.id, "integration", "epic/4-checkout", "user");
    const question = async (...tasks: string[]) =>
      (await cli(COMMANDS_PATH, { command: "tasks approve", args: { tasks } })).body.run!.question!;

    expect((await question("1")).body).not.toContain("merge");
    const inEpic = await question("2");
    expect(inEpic.body).toContain("the pull request may merge without you");
    expect(inEpic.facts[0]!.value).toContain("may merge into its epic's branch without you");
    const all = await question("1", "2", "3");
    expect(all.facts.map((f) => /may merge.*/.exec(f.value)?.[0])).toEqual([
      undefined,
      "may merge into its epic's branch without you",
      "may merge without you",
    ]);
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

  it("clears a task's labels and suggested model, and names the board in what it says to type", async () => {
    const s = await start();
    const services = servicesOf(s);
    const project = services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const made = services.tasks.create({ projectId: project.id, title: "One", labels: ["ui"] });
    const cli = as(s, keyOf(s).token);
    const edit = (args: Record<string, unknown>) =>
      cli(COMMANDS_PATH, { command: "tasks edit", args: { task: made.id, ...args } });
    await edit({ tier: "deep", tierReason: "Risky" });
    expect(services.tasks.summary(made.id)).toMatchObject({ labels: ["ui"], suggestedModel: { tier: "deep" } });
    expect((await edit({ labels: null, tier: null })).body.run?.state).toBe("done");
    expect(services.tasks.summary(made.id)).toMatchObject({ labels: [], suggestedModel: null });

    await s.add("Side");
    const mailed = services.tasks.create({ projectId: project.id, title: "Two", cameFrom: "email" });
    const { body } = await cli(COMMANDS_PATH, { command: "tasks show", args: { task: mailed.id } });
    expect(body.result?.text).toMatch(/Approval: needed\..* `tasks approve 2 --board \S+`/);
  });

  it("says why Sail isn't starting a task, and leaves out what an agent may do about it", async () => {
    const s = await start();
    const { services } = s.host.contexts()[0]!;
    const project = services.projects.create({ title: "Shop" });
    const task = asOwner(() =>
      services.tasks.create({
        projectId: project.id,
        title: "Sell",
        sail: true,
        plan: { phases: [{ title: "Do it", steps: [{ title: "Write it" }] }] },
      }),
    );
    asOwner(() => services.sail.setPaused(true));
    const { body } = await as(s, keyOf(s).token)(COMMANDS_PATH, {
      command: "tasks show",
      args: { task: String(task.number) },
    });
    expect(body.result?.text).toMatch(/^Not starting yet: Sail is paused$/m);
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
    expect(await error({ command: "backup boards" })).toContain("`backup key <repository>`");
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

/** How a request ended, once it did. */
const ended = (s: BoardsServer, who: ReturnType<typeof as>, id: string) =>
  vi.waitFor(async () => {
    const { body } = await who(commandRunPath(id));
    expect(body.run?.state).toMatch(/done|failed/);
    return body;
  }, SERVER_WAIT);

describe("what a command does", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("changes Sail's limit for every machine and for one, and lets that one follow again", async () => {
    const s = await start();
    const { fleet, sail } = servicesOf(s);
    const machine = fleet.add({
      instanceId: randomUUID(),
      name: "Engine",
      routes: [{ kind: "socket", deviceId: "engine" }],
    });
    const cli = as(s, keyOf(s).token);
    const limits = async (args: Record<string, unknown>) =>
      (await cli(COMMANDS_PATH, { command: "sail limits", args })).body.result?.data;
    expect(await limits({ max: "4" })).toEqual({ each: 4, machines: [{ name: "Engine", max: 4, own: false }] });
    expect(await limits({ max: "2", machine: "engine" })).toEqual({
      each: 4,
      machines: [{ name: "Engine", max: 2, own: true }],
    });
    expect(sail.machineLimits(machine.id)).toMatchObject({ own: true, limits: { maxConcurrent: 2 } });
    expect(await limits({ max: "default", machine: "Engine" })).toMatchObject({ machines: [{ max: 4, own: false }] });

    const agent = as(s, keyOf(s, "agent", "client").token);
    const { run } = (await agent(COMMANDS_PATH, { command: "sail limits", args: { max: "1", machine: "engine" } }))
      .body;
    expect(run!.question).toMatchObject({
      title: "Let 1 agent run at once on Engine?",
      facts: [
        { label: "Now", value: "4" },
        { label: "Then", value: "1" },
      ],
    });
    expect(sail.machineLimits(machine.id).own).toBe(false);
    await answer(s, run!.id, true);
    expect((await ended(s, agent, run!.id)).result?.data).toMatchObject({ machines: [{ max: 1, own: true }] });
  });

  it("makes an archived board run again, once an agent has a yes", async () => {
    const s = await start();
    const cli = as(s, keyOf(s).token);
    const agent = as(s, keyOf(s, "agent", "client").token);
    await s.add("Old");
    await cli(COMMANDS_PATH, { command: "boards archive", args: { board: "Old" } });
    const { run } = (await agent(COMMANDS_PATH, { command: "boards restore", args: { board: "Old" } })).body;
    expect(run).toMatchObject({ state: "waiting", question: { yes: "Restore board" } });
    expect(await names(s)).toContain("Old archived");
    await answer(s, run!.id, true);
    expect((await ended(s, agent, run!.id)).result?.text).toContain("Old runs again.");
    expect(await names(s)).toContain("Old open");
    const again = await cli(COMMANDS_PATH, { command: "boards restore", args: { board: "Old" } });
    expect(again.body.error?.message).toContain("open already");
  });

  it("updates Cortex to the version the yes was for", async () => {
    const release = {
      tag_name: "v1.6.0",
      published_at: "2026-11-01T10:00:00Z",
      html_url: releaseNotesUrl(BRAND_REPOSITORY!, "1.6.0"),
      assets: [{ name: SERVER_CHECKSUMS }],
    };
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
      { updateFetch: () => Promise.resolve(Response.json([release])), appVersion: "1.5.0" },
      { runner: () => null, update },
    );
    await s.json("/api/settings", { method: "PATCH", json: { checkForUpdates: false } });
    await s.json("/api/settings", { method: "PATCH", json: { checkForUpdates: true } });
    const agent = as(s, keyOf(s, "agent", "client").token);
    const other = await agent(COMMANDS_PATH, { command: "cortex update", args: { version: "1.5.5" } });
    expect(other.body.error?.message).toContain("v1.5.5 isn't on offer");
    const { run } = (await agent(COMMANDS_PATH, { command: "cortex update" })).body;
    expect(run!.question!.title).toBe("Update Cortex to v1.6.0?");
    expect(apply).not.toHaveBeenCalled();
    await answer(s, run!.id, true);
    expect((await ended(s, agent, run!.id)).run?.state).toBe("done");
    await vi.waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith("1.6.0"), SERVER_WAIT);
  });

  it("names a version that is too new to install, and when it can be", async () => {
    const release = {
      tag_name: "v1.6.0",
      published_at: new Date(Date.now() - 35 * 60_000).toISOString(),
      html_url: releaseNotesUrl(BRAND_REPOSITORY!, "1.6.0"),
      assets: [{ name: SERVER_CHECKSUMS }],
    };
    const s = await boardsServer(
      {
        signIn: LOCAL_SIGN_IN,
        startedBy: "docker",
        pollers: true,
        image: { version: "1.4.0", level: 1, volume: true },
      },
      { updateFetch: () => Promise.resolve(Response.json([release])), appVersion: "1.5.0" },
    );
    await s.json("/api/settings", { method: "PATCH", json: { checkForUpdates: false } });
    await s.json("/api/settings", { method: "PATCH", json: { checkForUpdates: true } });
    const cli = as(s, keyOf(s).token);
    const told = `v1.6.0 is out: ${release.html_url}\nIt can be installed in 1 hour 25 minutes.`;
    await vi.waitFor(
      async () => expect((await cli(COMMANDS_PATH, { command: "cortex version" })).body.result?.text).toContain(told),
      SERVER_WAIT,
    );
    const { error } = (await cli(COMMANDS_PATH, { command: "cortex update" })).body;
    expect(error).toMatchObject({ code: "CONFLICT", message: expect.stringContaining(told) });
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

  it("says that a restart cut off one that ran", async () => {
    const first = await start();
    const { token } = keyOf(first);
    vi.spyOn(first.host, "create").mockReturnValue(new Promise(() => {}));
    const asked = await as(first, token)(COMMANDS_PATH, {
      command: "boards create",
      args: { name: "Slow" },
      wait: false,
    });
    expect(asked.body.run?.state).toBe("running");
    await first.stop();
    const s = await boardsServer(first.config, { log: { warn: () => {}, info: () => {} } });
    expect((await ended(s, as(s, token), asked.body.run!.id)).run).toMatchObject({
      state: "failed",
      error: "Cortex restarted while this ran",
    });
  });

  it("answers a caller that doesn't wait while the command still runs", async () => {
    const s = await start();
    const cli = as(s, keyOf(s).token);
    const create = s.host.create.bind(s.host);
    let go = () => {};
    const held = new Promise<void>((resolve) => (go = resolve));
    const slowly = vi.spyOn(s.host, "create").mockImplementation(async (input) => (await held, create(input)));
    const asked = Date.now();
    const slow = await cli(COMMANDS_PATH, { command: "boards create", args: { name: "Slow" }, wait: false });
    expect(slow.body).toMatchObject({ run: { state: "running" }, result: null });
    expect(Date.now() - asked).toBeLessThan(10_000);
    go();
    expect((await ended(s, cli, slow.body.run!.id)).result?.text).toContain("Made the board Slow");
    // A quick one still gives what came of it.
    slowly.mockRestore();
    const quick = await cli(COMMANDS_PATH, { command: "sail pause", wait: false });
    expect(quick.body.run?.state).toBe("done");
  });
});

describe("a server whose first board can't be opened", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("runs the commands that say why and get it back, takes the yes, and ends a key", async () => {
    const first = await start();
    const { token } = keyOf(first);
    const other = keyOf(first, "agent", "client").token;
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
    // The page of the board that is broken shows what waits, and answers it.
    expect((await s.json<SessionInfo>(`${there}${SESSION_PATH}`)).commandAsks).toMatchObject([{ id: run!.id }]);
    renameSync(`${dbPath}.away`, dbPath);
    await s.json(`${there}${commandAnswerPath(run!.id)}`, { method: "POST", json: { yes: true } });
    expect((await ended(s, agent, run!.id)).result?.text).toContain("Main runs again.");
    expect(await names(s)).toEqual(["Main open", "Side open"]);
  });

  it("ends a computer's key at the broken board's address", async () => {
    const first = await start();
    const { token } = keyOf(first);
    const side = await first.add("Side");
    await first.stop();
    rmSync(side.folder, { recursive: true });
    const s = await boardsServer(first.config, { log: { warn: () => {}, info: () => {} } });
    const cli = as(s, token);
    expect((await cli(`/b/${side.id}${CLI_KEY_PATH}`, undefined, "DELETE")).status).toBe(204);
    expect((await cli(COMMANDS_PATH, { command: "whoami" })).status).toBe(401);
  });
});
