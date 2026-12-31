import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMMAND_FILES_PATH,
  commandAnswerPath,
  commandFilePartPath,
  commandFilePath,
  commandRunPath,
  COMMANDS_PATH,
  DEVICES_PATH,
  type AddDeviceResult,
  type BoardUpload,
  type CommandReply,
  type CommandRight,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config.ts";
import { startServer, type RunningServer } from "../server.ts";
import { CAPABILITIES } from "../http/routes/fleetApi.ts";
import { installLogStamp } from "../logging.ts";
import { withoutProcesses } from "../test/harness.ts";
import { ownFetch } from "../test/ownFetch.ts";
import { LOCAL_SIGN_IN, serverConfig } from "../test/serverConfig.ts";
import { createConnectionFile } from "./runner/connectionFile.ts";

// An agent's command line on a joined machine (ADR 0061): its runner passes the command on, and Cortex runs it.

type Args = Record<string, unknown>;
const skill = (name: string, says: string) => `---\nname: ${name}\ndescription: Looks\n---\n\n${says}\n`;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function start(config: Partial<Config>): Promise<RunningServer> {
  const homeDir = config.homeDir ?? mkdtempSync(join(tmpdir(), "commands-"));
  const server = await startServer(
    serverConfig({ ...config, homeDir }),
    withoutProcesses({
      log: { warn: () => {}, info: () => {} },
      runnerHost: { outward: { fileCheckMs: 50, retryDelay: () => 100 } },
    }),
  );
  cleanups.push(async () => {
    await server.close();
    rmSync(homeDir, { recursive: true, force: true });
  });
  return server;
}

/** Sends as a command line does, to the runner here: no key, and nothing of a browser's. */
async function cli(runner: RunningServer, path: string, json?: unknown, headers: Record<string, string> = {}) {
  const res = await ownFetch(`${runner.url}${path}`, {
    ...(json === undefined ? {} : { method: "POST", body: JSON.stringify(json) }),
    headers: { ...(json === undefined ? {} : { "content-type": "application/json" }), ...headers },
  });
  return {
    status: res.status,
    body: (await res.json()) as CommandReply & { error?: { code: string; message: string } },
  };
}

async function pair() {
  const cortex = await start({ signIn: LOCAL_SIGN_IN });
  const runner = await start({ role: "runner" });
  const own = (path: string, json: unknown) =>
    ownFetch(`${cortex.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: cortex.url },
      body: JSON.stringify(json),
    });
  const added = (await (await own(DEVICES_PATH, { kind: "runner", name: "engine" })).json()) as AddDeviceResult;
  const link = () =>
    createConnectionFile((runner.ctx.config as Config).homeDir).write({
      url: cortex.url,
      token: added.token,
      board: { instanceId: cortex.ctx.instanceId, name: "board" },
    });
  return { cortex, runner, own, link };
}

const connected = (runner: RunningServer) =>
  vi.waitFor(async () => expect((await cli(runner, COMMANDS_PATH, { command: "status" })).status).toBe(200), {
    timeout: 10_000,
    interval: 25,
  });

describe("a command an agent runs on a joined machine", { timeout: 30_000 }, () => {
  it("runs on Cortex under an agent's rights, and what waits runs once the owner says yes", async () => {
    const { cortex, runner, own, link } = await pair();
    const before = await cli(runner, COMMANDS_PATH, { command: "status" });
    expect([before.status, before.body.error?.message]).toEqual([409, expect.stringContaining("isn't connected")]);
    link();
    await connected(runner);

    const listed = await cli(runner, COMMANDS_PATH, { command: "boards list" });
    expect(listed.body.result?.data).toMatchObject({ boards: [{ isDefault: true }] });

    const agent = "claude-code";
    const made = await cli(runner, COMMANDS_PATH, { command: "boards create", args: { name: "Side" }, agent });
    expect(made.body.run).toMatchObject({ state: "done", by: { agent: true } });
    expect(made.body.run?.by.name).toMatch(/^claude-code on /);

    const asked = await cli(runner, COMMANDS_PATH, { command: "boards archive", args: { board: "Side" }, agent });
    expect(asked.body.run?.state).toBe("waiting");
    const side = () => cortex.boards!.list().find((board) => board.name === "Side")?.state;
    expect(side()).toBe("open");

    const { id } = asked.body.run!;
    const following = cli(runner, `${commandRunPath(id)}?wait=20`);
    expect((await own(commandAnswerPath(id), { yes: true })).status).toBe(200);
    expect((await following).body.run?.state).toBe("done");
    expect(side()).toBe("archived");
  });

  it("works on a task as its tools do: under its own name, on its machine, with no yes of its own", async () => {
    const { cortex, runner, own, link } = await pair();
    link();
    await connected(runner);
    const { services } = cortex.ctx;
    /** The owner's yes on the board, and how the command ended. */
    const agreed = async ({ run: asked }: CommandReply) => {
      const following = cli(runner, `${commandRunPath(asked!.id)}?wait=20`);
      expect((await own(commandAnswerPath(asked!.id), { yes: true })).status).toBe(200);
      await following;
      return vi.waitFor(async () => {
        const { body } = await cli(runner, commandRunPath(asked!.id));
        expect(body.run?.endedAt).not.toBeNull();
        return body;
      });
    };
    const run = async (command: string, args: Record<string, unknown>) =>
      (await cli(runner, COMMANDS_PATH, { command, args, agent: "claude-code" })).body;
    const [machine] = services.fleet.list();

    const plan = "## Do\n- [ ] It";
    const made = await run("tasks create", { title: "Ship it", general: true, markdown: plan });
    expect(made.run?.state).toBe("done");
    const task = services.tasks.summaries({}).find((t) => t.title === "Ship it")!;
    expect(task.gate?.origin).toMatchObject({ kind: "runner", id: machine!.id });

    const asked = await run("tasks approve", { tasks: ["1"] });
    expect(asked.run).toMatchObject({ state: "waiting", question: { title: "Approve #1?" } });
    // Its text is another by the time of the yes, which was for what it said.
    services.tasks.update(task.id, { description: "And drop the table" }, "claude-code on engine");
    expect((await agreed(asked)).run).toMatchObject({
      state: "failed",
      error: expect.stringContaining("changed since"),
    });
    expect(services.tasks.summary(task.id).gate?.needed).toBe(true);
    const again = await agreed(await run("tasks approve", { tasks: ["1"] }));
    expect(again).toMatchObject({
      run: { state: "done" },
      result: { text: expect.stringMatching(/^Approved #1/) },
    });
    expect(services.tasks.summary(task.id).gate?.needed).toBe(false);

    expect((await run("tasks move", { task: "1", status: "in_progress" })).run?.state).toBe("done");
    expect(services.holds.get(task.id)?.machineId).toBe(machine!.id);
    expect((await run("step", { task: "1", step: "1.1", status: "done" })).run?.state).toBe("done");
    expect((await run("tasks stop", { task: "1" })).run?.state).toBe("waiting");
    const { events } = services.tasks.detail(task.id);
    const actors = events.filter((e) => e.type !== "approved").map((e) => e.actor);
    expect(new Set(actors)).toEqual(new Set([expect.stringMatching(/^claude-code on /)]));
  });

  it("passes the files of commands on, both ways, for an agent here alone", async () => {
    const { cortex, runner, own, link } = await pair();
    const begin = (url: string, headers: Record<string, string> = {}, bytes = 2) =>
      ownFetch(`${url}${COMMAND_FILES_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ bytes, name: "x.boards" }),
      });
    expect((await begin(runner.url)).status).toBe(409);
    link();
    await connected(runner);
    const agent = "claude-code";
    const run = async (command: string, args: Args) =>
      (await cli(runner, COMMANDS_PATH, { command, args, agent })).body;
    const agreed = async ({ run: asked }: CommandReply) => {
      expect(asked?.state).toBe("waiting");
      expect((await own(commandAnswerPath(asked!.id), { yes: true })).status).toBe(200);
      return vi.waitFor(async () => {
        const { body } = await cli(runner, commandRunPath(asked!.id));
        expect(body.run?.endedAt).not.toBeNull();
        return body;
      });
    };

    const exported = await run("boards export", { all: true });
    expect((await ownFetch(`${runner.url}${commandFilePath(exported.run!.id)}`)).status).toBe(409);
    await agreed(exported);
    const file = await ownFetch(`${runner.url}${commandFilePath(exported.run!.id)}`);
    const bytes = Buffer.from(await file.arrayBuffer());
    expect([file.status, bytes.length]).toEqual([200, Number(file.headers.get("content-length"))]);
    expect(file.headers.get("content-disposition")).toMatch(/\.boards"$/);

    const sent = (await (await begin(runner.url, {}, bytes.length)).json()) as BoardUpload;
    const part = await ownFetch(`${runner.url}${commandFilePartPath(sent.id, 0)}`, { method: "PUT", body: bytes });
    expect(await part.json()).toMatchObject({ id: sent.id, missing: [] });
    const added = await agreed(await run("boards import", { file: sent.id }));
    expect(added).toMatchObject({ run: { state: "done" }, result: { text: expect.stringMatching(/^Added 1 board/) } });
    expect(cortex.boards!.list()).toHaveLength(2);

    // The credential opens the files, and no command: those come over the connection, with the agent's name.
    const { token } = createConnectionFile((runner.ctx.config as Config).homeDir).read()!;
    const headers = { authorization: `Bearer ${token}` };
    expect((await ownFetch(`${cortex.url}${COMMANDS_PATH}/abc`, { headers })).status).toBe(403);
    expect((await begin(cortex.url, headers)).status).toBe(201);
    // A page isn't an agent.
    expect((await begin(runner.url, { origin: runner.url })).status).toBe(403);
  });

  it("shows its machine's own log, masked, and says so when its runner is too old for that", async () => {
    const line = `one line ${Date.now()}`;
    const quiet = (..._line: unknown[]) => {};
    const target = { log: quiet, info: quiet, warn: quiet, error: quiet, debug: quiet };
    const undo = installLogStamp(target);
    cleanups.push(undo);
    target.info(`[git] ${line}, Bearer abcdef0123456789`);
    const { cortex, runner, link } = await pair();
    link();
    await connected(runner);
    const { integrations, services } = cortex.ctx;
    const [machine] = services.fleet.list();
    const logs = async (args: Args) =>
      (await cli(runner, COMMANDS_PATH, { command: "logs", args, agent: "codex" })).body;
    await vi.waitFor(async () =>
      expect((await logs({ machine: machine!.name, search: line })).result?.data).toEqual({
        lines: [expect.stringContaining(`[git] ${line}, Bearer ***`)],
      }),
    );
    expect((await logs({ machine: "nuc" })).error?.message).toContain("There is no machine nuc");

    const at = CAPABILITIES.indexOf("logs");
    CAPABILITIES.splice(at, 1);
    cleanups.push(() => void CAPABILITIES.splice(at, 0, "logs"));
    await integrations.fleet.check(machine!.id);
    expect((await logs({ machine: machine!.id })).error?.message).toContain("update it first");
  });

  it("has an automation it wrote switched on by the owner's yes, for the version they were asked about", async () => {
    const { cortex, runner, own, link } = await pair();
    link();
    await connected(runner);
    const { services } = cortex.ctx;
    services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const run = async (command: string, args: Record<string, unknown>) =>
      (await cli(runner, COMMANDS_PATH, { command, args, agent: "claude-code" })).body;
    const ended = async (id: string) => {
      expect((await own(commandAnswerPath(id), { yes: true })).status).toBe(200);
      return vi.waitFor(async () => {
        const { body } = await cli(runner, commandRunPath(id));
        expect(body.run?.endedAt).not.toBeNull();
        return body.run!;
      });
    };
    const draft = (body: string, more: Record<string, unknown> = {}) =>
      run("automations draft", {
        automation: {
          name: "Tidy",
          trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 24 } },
          action: { kind: "script", language: "node", body },
        },
        projects: ["App"],
        ...more,
      });
    expect((await draft("console.log('one')")).run?.state).toBe("done");
    const [made] = services.customAutomations.list();
    const waits = () => services.automationRequests.get(made!.id);
    expect(waits()).not.toBeNull();

    const first = await run("automations approve", { automation: "Tidy" });
    expect(first.run).toMatchObject({ state: "waiting", question: { title: "Switch on “Tidy”?" } });
    // Written anew meanwhile.
    expect((await draft("console.log('two')", { replaces: "Tidy" })).run?.state).toBe("done");
    expect((await ended(first.run!.id)).state).toBe("failed");
    expect(waits()).not.toBeNull();

    const second = await run("automations approve", { automation: "Tidy" });
    expect((await ended(second.run!.id)).state).toBe("done");
    expect(waits()).toBeNull();
  });

  it("changes a setting on a yes its agent passes on, only where the owner lets it, and never the weightier ones", async () => {
    const { cortex, runner, link } = await pair();
    link();
    await connected(runner);
    const { services } = cortex.ctx;
    const set = async (setting: string, value: string, saidYes = true) =>
      (
        await cli(runner, COMMANDS_PATH, {
          command: "settings set",
          args: { setting, value },
          agent: "claude-code",
          saidYes,
        })
      ).body.run!;
    const passedOn = () => services.notifications.list({ kind: "yes_passed_on" }).items;

    // Off, as every machine starts: the agent's word changes nothing.
    expect((await set("auto-review", "on")).state).toBe("waiting");
    expect(services.settings.get().autoReview).toBe(false);

    const [machine] = services.fleet.list();
    const allowed = await ownFetch(`${cortex.url}/api/fleet/${machine!.id}/pass-on-yes`, {
      method: "PUT",
      headers: { "content-type": "application/json", origin: cortex.url },
      body: JSON.stringify({ passesOnYes: true }),
    });
    expect(allowed.status).toBe(200);
    const done = await set("auto-review", "on");
    expect(done).toMatchObject({
      state: "done",
      answeredBy: expect.stringMatching(/^you, passed on by claude-code on /),
    });
    expect(services.settings.get().autoReview).toBe(true);
    expect(passedOn()).toMatchObject([{ body: expect.stringContaining("auto-review: off → on") }]);

    // One too long for the bell is told in short there, and is read in full to change it back.
    const tickets = (name: string) =>
      JSON.stringify([
        { id: "t", name, autoLink: false, importTools: [], importInstructions: `Read ${"very ".repeat(60)}closely` },
      ]);
    expect((await set("ticket-systems", tickets("Old one"))).state).toBe("done");
    const long = await set("ticket-systems", tickets("New one"));
    expect(long).toMatchObject({ state: "done", error: null });
    expect(passedOn()[0]!.body).toMatch(/ticket-systems: .*Old one.* → .*New one/);
    // Within what the bell shows of it on a phone.
    expect(passedOn()[0]!.body.indexOf(`history ${long.id}`)).toBeLessThan(110);
    const kept = await cli(runner, COMMANDS_PATH, { command: "history", args: { id: long.id }, agent: "claude-code" });
    expect(kept.body.result?.text).toMatch(/ticket-systems, before:[^]*Old one[^]*ticket-systems, after:[^]*New one/);

    // Without the word it waits, as it does for what always takes a yes on the board.
    expect((await set("review-max-rounds", "2", false)).state).toBe("waiting");
    expect(await set("agent-t3-threads", "on")).toMatchObject({ state: "waiting", question: { always: true } });
    expect(services.settings.get().agentT3Threads).toBe(false);
    const resumed = await cli(runner, COMMANDS_PATH, { command: "sail pause", agent: "claude-code" });
    expect(resumed.body.run?.state).toBe("done");
    const resume = { command: "sail resume", agent: "claude-code", saidYes: true };
    expect((await cli(runner, COMMANDS_PATH, resume)).body.run?.state).toBe("waiting");

    // The setting that decides it is no setting a command changes, and an agent can't reach it otherwise.
    for (const name of ["passes-on-yes", "passesOnYes", "pass-on-yes"]) {
      const refused = await cli(runner, COMMANDS_PATH, {
        command: "settings set",
        args: { setting: name, value: "on" },
        agent: "claude-code",
        saidYes: true,
      });
      expect(refused.body.error?.message).toContain("There is no setting");
    }
    services.devices.setPassesOnYes(services.devices.list().find((d) => d.kind === "runner")!.id, false);
    expect((await set("auto-review", "off")).state).toBe("waiting");
    expect(passedOn()).toHaveLength(3);
  });

  // Each command with its words for the yes that is passed on, then for the owner's own key.
  const ENDS: Array<[command: string, right: CommandRight | "saidYes", passed: Args, own?: Args]> = [
    ["sail runs", "anyone", {}],
    ["automations list", "anyone", {}],
    ["recurring add", "anyone", { name: "Audit", title: "Look", projectId: "App", every: 7 }],
    ["projects checks show", "anyone", { projectId: "App" }],
    ["settings list", "anyone", {}],
    ["notifications read", "anyone", { all: true }],
    ["labels colour", "anyone", { label: "bug", hue: 20 }],
    ["skills show", "anyone", { skill: "look" }],
    ["sail set", "saidYes", { automation: "Review PRs", mode: "preview" }, { automation: "Review PRs", mode: "on" }],
    ["projects set", "saidYes", { projectId: "App", name: "One" }, { projectId: "One", name: "App" }],
    ["projects order", "saidYes", { projects: ["Site"] }, { projects: ["App"] }],
    ["projects checks set", "saidYes", { projectId: "App", switch: "on" }, { projectId: "App", switch: "off" }],
    ["settings set", "saidYes", { setting: "auto-review", value: "on" }, { setting: "auto-review", value: "off" }],
    ["models set", "saidYes", { name: "pr-review", model: "deep" }, { name: "pr-review", model: "light" }],
    ["automations approve", "alwaysAsks", { automation: "Tidy" }],
    ["automations delete", "alwaysAsks", { automation: "Tidy" }],
    ["projects delete", "alwaysAsks", { projectId: "Site" }],
    ["settings set", "alwaysAsks", { setting: "agent-t3-threads", value: "on" }],
    ["skills add", "alwaysAsks", { body: skill("see", "See.") }],
    ["skills edit", "alwaysAsks", { skill: "look", switch: "off" }],
    ["skills remove", "alwaysAsks", { skill: "look" }],
    ["suggestions accept", "alwaysAsks", { suggestion: "look" }],
    // Last, as it leaves nothing to accept.
    ["suggestions reject", "agentAsks", { suggestion: "look" }],
  ];

  it("has the same rights as an agent with the owner's key, and less than the owner", async () => {
    const { cortex, runner, own, link } = await pair();
    link();
    await connected(runner);
    const { services } = cortex.ctx;
    for (const title of ["App", "Site"])
      services.projects.create({ title, repository: `github.com/acme/${title.toLowerCase()}` });
    services.skills.add({ body: skill("look", "Look twice.") });
    services.settings.update({
      reviewSkill: { source: "global", name: "look", path: "~/.claude/skills/look/SKILL.md" },
    });
    const target = "skill:look";
    const { hash } = services.suggestions.read(target);
    services.suggestions.suggest(
      { target, baseHash: hash, proposed: skill("look", "Look once."), rationale: "Shorter" },
      "claude",
    );
    const drafted = await cli(runner, COMMANDS_PATH, {
      command: "automations draft",
      args: {
        automation: {
          name: "Tidy",
          trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 24 } },
          action: { kind: "script", language: "node", body: "console.log('one')" },
        },
        projects: ["App"],
      },
      agent: "claude-code",
    });
    expect(drafted.body.run?.state).toBe("done");
    const machine = services.devices.list().find((device) => device.kind === "runner")!;
    services.devices.setPassesOnYes(machine.id, true);
    const { token } = services.devices.add({ kind: "cli", name: "laptop" });

    /** How it stands once it was sent. What waits gets a no, so that the next may ask the same. */
    const state = async (at: RunningServer, input: Record<string, unknown>, headers = {}) => {
      const { body } = await cli(at, COMMANDS_PATH, input, headers);
      if (body.error) return body.error.message;
      if (body.run?.state !== "waiting") return "at once";
      expect((await own(commandAnswerPath(body.run.id), { yes: false })).status).toBe(200);
      return "waits";
    };
    const key = { authorization: `Bearer ${token}` };
    const agent = "claude-code";
    for (const [command, right, passed, owners = passed] of ENDS) {
      const waits = right === "anyone" ? "at once" : "waits";
      const input = { command, args: passed };
      const what = `${command} ${JSON.stringify(passed)}`;
      expect([what, await state(runner, { ...input, agent })]).toEqual([what, waits]);
      if (right === "anyone") continue;
      expect([what, await state(cortex, { ...input, agent }, key)]).toEqual([what, waits]);
      expect([what, await state(cortex, { ...input, agent, saidYes: true }, key)]).toEqual([what, "waits"]);
      const counts = right === "saidYes" ? "at once" : "waits";
      expect([what, await state(runner, { ...input, agent, saidYes: true })]).toEqual([what, counts]);
      const mine = right === "alwaysAsks" ? "waits" : "at once";
      expect([what, await state(cortex, { command, args: owners }, key)]).toEqual([what, mine]);
    }
  });

  it("says that Cortex is away as it restarts, and follows a command on once it is back", async () => {
    const { cortex, runner, link } = await pair();
    link();
    await connected(runner);
    const agent = "claude-code";
    await cli(runner, COMMANDS_PATH, { command: "sail pause", agent });
    const { id } = (await cli(runner, COMMANDS_PATH, { command: "sail resume", agent })).body.run!;

    const { homeDir } = cortex.ctx.config as Config;
    const port = Number(new URL(cortex.url).port);
    const following = cli(runner, `${commandRunPath(id)}?wait=20`);
    await cortex.close();
    // A look that Cortex answered as it closed is fine too; the next one finds nobody.
    expect([200, 503]).toContain((await following).status);
    const away = await cli(runner, commandRunPath(id));
    expect([away.status, away.body.error]).toEqual([
      503,
      { code: "UNAVAILABLE", message: expect.stringMatching(/can't be reached from this machine now$/) },
    ]);
    const asked = await cli(runner, COMMANDS_PATH, { command: "status", agent });
    expect(asked.body.error).toMatchObject({
      code: "UNAVAILABLE",
      message: expect.stringContaining("nothing was run"),
    });

    await start({ signIn: LOCAL_SIGN_IN, homeDir, port });
    await vi.waitFor(
      async () => expect((await cli(runner, commandRunPath(id))).body.run).toMatchObject({ id, state: "waiting" }),
      { timeout: 10_000, interval: 50 },
    );
  });

  it("passes a refusal on with its code, and takes nothing from a page", async () => {
    const { runner, link } = await pair();
    link();
    await connected(runner);
    const missing = await cli(runner, commandRunPath("nope"));
    expect([missing.status, missing.body.error?.code]).toEqual([404, "NOT_FOUND"]);
    const wrong = await cli(runner, COMMANDS_PATH, { command: "boards archive", args: { board: "none such" } });
    expect(wrong.status).toBeGreaterThanOrEqual(400);
    const page = await cli(runner, COMMANDS_PATH, { command: "status" }, { origin: runner.url });
    expect(page.status).toBe(403);
  });
});
