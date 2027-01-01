import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { taskLabel, type Machine } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../config.ts";
import { startServer, type RunningServer } from "../../server.ts";
import { TEST_SIGN_IN, withoutProcesses } from "../../test/harness.ts";
import { git } from "../../test/gitRepo.ts";
import { serverConfig } from "../../test/serverConfig.ts";
import { asOwner } from "../../test/signIn.ts";
import type { IntegrationOverrides } from "../../integrations/deps.ts";
import { createConnectionFile } from "./connectionFile.ts";

// A runner of a Cortex keeps no copies, and its agents' calls go to Cortex over its connection (ADR 0042): real servers on
// real sockets.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const quiet = { warn: () => {}, info: () => {} };
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000, interval: 25 });

async function start(config: Partial<Config>, overrides: IntegrationOverrides = {}): Promise<RunningServer> {
  const full = serverConfig(config);
  const server = await startServer(
    full,
    withoutProcesses({
      log: quiet,
      runnerHost: {
        outward: {
          fileCheckMs: 50,
          retryDelay: (failures) => (failures > 100 ? 60_000 : 100),
          hold: { callMs: 2_000 },
        },
      },
      ...overrides,
    }),
  );
  cleanups.push(async () => {
    await server.close();
    if (!config.homeDir) rmSync(full.homeDir, { recursive: true, force: true });
  });
  return server;
}

const startCortex = (overrides: IntegrationOverrides = {}) =>
  start(
    {
      role: "cortex",
      signIn: TEST_SIGN_IN,
    },
    overrides,
  );

const machinesOf = (server: RunningServer): Machine[] => server.ctx.integrations.fleet.list().machines;

/** A Cortex and a runner connected to it as `name`. */
async function joined(name = "engine", userHome?: string) {
  const cortex = await startCortex();
  const runner = await start({ role: "runner", ...(userHome ? { userHome } : {}) });
  const { token } = cortex.ctx.services.devices.add({ kind: "runner", name });
  createConnectionFile((runner.ctx.config as Config).homeDir).write({
    url: cortex.url,
    token,
    board: { instanceId: cortex.ctx.instanceId, name: "board" },
  });
  const machine = await until(() => {
    const found = machinesOf(cortex).find((m) => m.name === name && m.connection === "connected");
    expect(found).toBeDefined();
    return found!;
  });
  const link = await until(() => {
    const found = runner.ctx.runner?.cortex() ?? null;
    expect(found).not.toBeNull();
    return found!;
  });
  return { cortex, runner, machine, link };
}

/**
 * An agent's MCP client on the machine, calling the runner as agents there do. A stateless server reads its name on a
 * tool call from the User-Agent, which `userAgent` sets.
 */
async function agentOn(runner: RunningServer, name = "claude-code", userAgent?: string) {
  const client = new Client({ name, version: "1.0.0" });
  const requestInit = userAgent ? { headers: { "user-agent": userAgent } } : undefined;
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${runner.url}/mcp`), requestInit ? { requestInit } : undefined),
  );
  cleanups.push(() => client.close());
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name: tool, arguments: args });
    const first = (result.content as Array<{ type: string; text?: string }>)[0];
    return { text: first?.text ?? "", isError: result.isError === true };
  };
  return { client, call };
}

describe("a runner of a Cortex asks it over its connection", { timeout: 30_000 }, () => {
  it("is refused for a board that isn't on the server", async () => {
    const { runner } = await joined();
    await expect(
      runner.ctx.outward!.ask("nope", "callTool", { name: "list_projects", arguments: {} }, 5_000),
    ).rejects.toThrow("There is no board nope");
  });
});

describe("an agent on a machine of a Cortex", { timeout: 30_000 }, () => {
  /** A Cortex with a project whose folder is set up on the machine, and an agent there. */
  async function working() {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "pass-through-")));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const folder = join(home, "app");
    mkdirSync(folder);
    git(folder, "init", "--quiet");
    git(folder, "remote", "add", "origin", "git@github.com:acme/app.git");
    const { cortex, runner, machine, link } = await joined("engine", home);
    const { services, integrations } = cortex.ctx;
    const project = services.projects.create({ title: "App", repository: "github.com/acme/app" });
    await until(() => expect(integrations.machineProjects.state(machine.id, project.id)).not.toBe("unknown"));
    await integrations.machineProjects.set(machine.id, project.id, folder);
    const agent = await agentOn(runner);
    return { cortex, runner, machine, link, services, project, folder, home, agent };
  }

  it("files, reads, links, starts and changes tasks on Cortex, under its own name, and the machine keeps none", async () => {
    const { services, project, folder, agent, runner, machine } = await working();
    const ok = async (tool: string, args: Record<string, unknown> = {}) => {
      const reply = await agent.call(tool, args);
      expect(reply, `${tool}: ${reply.text}`).toMatchObject({ isError: false });
      return reply.text;
    };
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const other = asOwner(() => services.tasks.create({ projectId: project.id, title: "Not on this machine", plan }));

    // The tools are Cortex's own, with its fields, and one left out of the list for being seldom used works too.
    const { tools } = await agent.client.listTools();
    const add = tools.find((t) => t.name === "add_to_backlog")!;
    expect(Object.keys(add.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["projectId", "cameFrom"]));
    expect(tools.map((t) => t.name)).not.toContain("get_automation");
    await ok("get_automation");

    // Filed by folder: Cortex's project, numbered there, with no prefix of the machine.
    const markdown = "## Build\n- [ ] Write it";
    await ok("create_task", { workspacePath: folder, title: "Made here", markdown, actor: "claude-code" });
    const made = services.tasks.summaries({ projectId: project.id }).find((t) => t.title === "Made here")!;
    expect(taskLabel(made)).toBe("#2");
    const created = services.tasks.detail(made.id).events.find((entry) => entry.type === "created");
    expect(created?.actor).toBe("claude-code on engine");

    // A task the machine never had is read and changed as any other, and isn't on the machine for it.
    const read = await ok("get_task", { task: taskLabel(other) });
    expect(read).toContain("Not on this machine");
    expect(read).toContain("Board: Cortex, which engine passes your calls to");
    await ok("add_note", { task: other.id, text: "From the machine", actor: "claude-code" });
    expect(services.tasks.detail(other.id).events.find((e) => e.type === "note")?.actor).toBe("claude-code on engine");
    expect(services.tasks.summary(other.id).hold).toBeNull();

    // Its session is linked as one on this machine. Which terminal it is in only the runner can say.
    const sessionId = "0a54048e-6927-4cf7-b070-aea7cd3801cc";
    const agentSession = { harness: "claude-code", sessionId, cwd: folder, tmux: "theirs" };
    await ok("link", { task: taskLabel(made), agentSession, label: "Implementing" });
    const link = services.tasks.detail(made.id).links.find((l) => l.kind === "agent_session");
    expect(link).toMatchObject({ ref: { sessionId, machine: { id: runner.ctx.instanceId, name: "engine" } } });
    expect((link as { ref: { tmux?: string } }).ref.tmux).toBeUndefined();

    // A task its agent starts, or finished at once, is the machine's from then on, and is still changed on Cortex.
    const quick = asOwner(() => services.tasks.create({ projectId: project.id, title: "Done at once", plan }));
    for (const [id, status] of [
      [other.id, "in_progress"],
      [quick.id, "review"],
    ] as const) {
      expect(await ok("move_task", { task: id, status })).toContain("engine has it now");
      const here = { machineId: machine.id };
      expect(services.tasks.summary(id)).toMatchObject({ status, hold: here, ranOn: here });
    }
    expect(await ok("get_task", { task: other.id })).toContain(
      `Held by: ${machine.name} (the machine this task runs on`,
    );
    await ok("update_step", { task: other.id, step: "1.1", status: "in_progress" });
    expect(services.tasks.detail(other.id).phases[0]!.steps[0]!.status).toBe("in_progress");
    await ok("update_task", { task: other.id, addBlockedBy: [made.id] });
    expect(services.tasks.summary(other.id).blockedBy.map((b) => b.id)).toEqual([made.id]);

    expect(runner.ctx.services.tasks.summaries({}), "tasks copied to the machine").toEqual([]);
  });

  it("files a task in the project of a folder here, or moves it there, by the git remote only where it has one", async () => {
    const { cortex, runner, services, project: app, machine, agent, home } = await working();
    services.projects.ensureGeneral();
    const other = services.projects.create({ title: "Other", repository: "github.com/acme/other" });
    const elsewhere = join(home, "other");
    mkdirSync(elsewhere);
    git(elsewhere, "init", "--quiet");
    git(elsewhere, "remote", "add", "origin", "git@github.com:acme/other.git");
    const moving = asOwner(() => services.tasks.create({ projectId: app.id, title: "Moving", plan: undefined }));
    expect(await agent.call("update_task", { task: moving.id, moveToWorkspacePath: elsewhere })).toMatchObject({
      isError: false,
    });
    expect(services.tasks.summary(moving.id).projectId).toBe(other.id);
    // By the home folder's short name too, as the board writes a checkout in an automation's prompt.
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const back = await agent.call("update_task", { task: moving.id, moveToWorkspacePath: "~/app" });
    expect(back).toMatchObject({ isError: false });
    expect(services.tasks.summary(moving.id).projectId).toBe(app.id);
    expect((await agent.call("list_tasks", { workspacePath: "~/app" })).text).toContain("Moving");
    vi.unstubAllEnvs();

    const notes = join(home, "notes");
    mkdirSync(join(notes, "drafts"), { recursive: true });
    const plain = join(home, "plain-repo");
    mkdirSync(plain);
    git(plain, "init", "--quiet");

    const made = await agent.call("add_to_backlog", { workspacePath: notes, title: "Tidy the notes" });
    expect(made.isError).toBe(false);
    expect(made.text).toContain(`Created a NEW project notes at ${notes} on its machine`);
    const project = services.projects.list().find((p) => p.title === "notes")!;
    // Keyed by the folder the agent named and the machine it called from, which runs its work.
    expect(project).toMatchObject({ onMachine: { machineId: machine.id, folder: notes }, runOn: machine.id });
    expect(services.tasks.summaries({ projectId: project.id }).map((t) => t.title)).toEqual(["Tidy the notes"]);

    // A folder in it is the same project; a git repository with no remote is one of its own, at its root.
    const again = await agent.call("add_to_backlog", { workspacePath: join(notes, "drafts"), title: "Again" });
    expect(again).toMatchObject({ isError: false });
    expect(again.text).not.toContain("NEW project");
    expect(services.tasks.summaries({ projectId: project.id })).toHaveLength(2);
    const listed = await agent.call("list_tasks", { workspacePath: notes });
    expect(listed.text).toContain("Again");
    expect((await agent.call("add_to_backlog", { workspacePath: plain, title: "In the repo" })).isError).toBe(false);
    expect(services.projects.list().find((p) => p.title === "plain-repo")?.onMachine).toEqual({
      machineId: machine.id,
      folder: plain,
      remote: null,
    });
    expect(services.tasks.summaries({ projectId: services.projects.general().id })).toEqual([]);

    // An agent in a folder with no remote may file into another project by its repository: that isn't the folder's.
    const shop = services.projects.create({ title: "Shop", repository: "github.com/acme/shop" });
    const named = await agent.call("add_to_backlog", {
      workspacePath: notes,
      repository: "github.com/acme/shop",
      title: "For the shop",
    });
    expect(named).toMatchObject({ isError: false });
    expect(services.tasks.summaries({ projectId: shop.id }).map((t) => t.title)).toEqual(["For the shop"]);
    expect(services.projects.get(project.id).onMachine?.remote).toBeNull();

    // The repository gains a remote: its tasks still go to the folder's project until the owner gives it the repository.
    const inRepo = services.projects.list().find((p) => p.title === "plain-repo")!;
    git(plain, "remote", "add", "origin", "git@github.com:acme/plain.git");
    const after = await agent.call("add_to_backlog", { workspacePath: plain, title: "Still here" });
    expect(after).toMatchObject({ isError: false });
    expect(after.text).not.toContain("NEW project");
    // ...and the board keeps the remote it named, for the owner to key the project by.
    expect(services.projects.get(inRepo.id).onMachine?.remote).toBe("github.com/acme/plain");
    asOwner(() => services.projects.update(inRepo.id, { repository: "github.com/acme/plain" }));
    expect(services.projects.get(inRepo.id).onMachine).toBeNull();
    expect((await agent.call("add_to_backlog", { workspacePath: plain, title: "Keyed" })).text).not.toContain(
      "NEW project",
    );
    expect(services.tasks.summaries({ projectId: inRepo.id }).map((t) => t.title)).toEqual([
      "In the repo",
      "Still here",
      "Keyed",
    ]);

    // A folder project this machine has run a task of (so it maps the folder to the board's project) still reports the
    // remote it gains.
    const mapped = join(home, "mapped");
    mkdirSync(mapped);
    git(mapped, "init", "--quiet");
    expect((await agent.call("add_to_backlog", { workspacePath: mapped, title: "Mapped" })).isError).toBe(false);
    const ofFolder = services.projects.list().find((p) => p.title === "mapped")!;
    await runner.ctx.services.workingCopies.folderProject({
      id: ofFolder.id,
      title: ofFolder.title,
      remote: null,
      remoteUrl: null,
      folder: mapped,
    });
    git(mapped, "remote", "add", "origin", "git@github.com:acme/mapped.git");
    expect((await agent.call("list_tasks", { workspacePath: mapped })).isError).toBe(false);
    expect(services.projects.get(ofFolder.id).onMachine?.remote).toBe("github.com/acme/mapped");

    // Straight to Cortex, a folder names nothing: there is no machine to say where it is.
    const direct = cortex.ctx.services.projects.knows({ workspacePath: notes });
    expect(direct).toBe(false);
  });
});
