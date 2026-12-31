import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolReply, planScreenshots, taskLabel, type Machine } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../config.ts";
import { startServer, type RunningServer } from "../../server.ts";
import { TEST_SIGN_IN, withoutProcesses } from "../../test/harness.ts";
import { git } from "../../test/gitRepo.ts";
import { serverConfig } from "../../test/serverConfig.ts";
import { asOwner } from "../../test/signIn.ts";
import type { IntegrationOverrides } from "../../integrations/deps.ts";
import { createConnectionFile } from "./connectionFile.ts";
import { CortexUnreachableError } from "./cortexLink.ts";

// A runner of a Cortex keeps no copies, and its agents' calls go to Cortex over its connection (ADR 0042): real servers on
// real sockets.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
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
  it("runs any tool there, as the agent on that machine", async () => {
    const { cortex, link } = await joined();
    const { services } = cortex.ctx;
    const project = services.projects.create({ title: "App", repository: "github.com/acme/app" });

    const reply = CallToolReply.parse(
      await link.ask("callTool", {
        name: "add_to_backlog",
        arguments: { projectId: project.id, title: "Filed from the machine" },
        actor: "claude-code",
      }),
    );
    expect(reply.isError).toBe(false);
    const [task] = services.tasks.summaries({ projectId: project.id });
    expect(task).toMatchObject({ title: "Filed from the machine" });
    // Numbered by Cortex, as every task is: no machine prefix.
    expect(taskLabel(task!)).toBe("#1");
    const created = services.tasks.detail(task!.id).events.find((entry) => entry.type === "created");
    expect(created?.actor).toBe("claude-code on engine");
  });

  it("is refused for a board that isn't on the server", async () => {
    const { runner } = await joined();
    await expect(
      runner.ctx.outward!.ask("nope", "callTool", { name: "list_projects", arguments: {} }, 5_000),
    ).rejects.toThrow("There is no board nope");
  });
});

/** A one-pixel PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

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

  it("reads and changes the board on Cortex, whatever task it names, and every write is Cortex's", async () => {
    const { services, project, folder, agent, runner } = await working();
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const other = asOwner(() => services.tasks.create({ projectId: project.id, title: "Not on this machine", plan }));

    // Filed by folder: Cortex's project, numbered there.
    const created = await agent.call("create_task", {
      workspacePath: folder,
      title: "Made on the machine",
      markdown: "## Build\n- [ ] Write it",
    });
    expect(created.isError).toBe(false);
    const made = services.tasks.summaries({ projectId: project.id }).find((t) => t.title === "Made on the machine")!;
    expect(taskLabel(made)).toBe("#2");
    // Nothing of it on the machine.
    expect(runner.ctx.services.tasks.summaries({}).length).toBe(0);

    // A task the machine never had is read and changed as any other.
    const read = await agent.call("get_task", { task: taskLabel(other) });
    expect(read.text).toContain("Not on this machine");
    expect(read.text).toContain("Board: Cortex, which engine passes your calls to");
    expect((await agent.call("update_step", { task: other.id, step: "1.1", status: "in_progress" })).isError).toBe(
      false,
    );
    expect(services.tasks.detail(other.id).phases[0]!.steps[0]!.status).toBe("in_progress");
    expect(
      (await agent.call("add_note", { task: other.id, text: "From the machine", actor: "claude-code" })).isError,
    ).toBe(false);
    const note = services.tasks.detail(other.id).events.find((e) => e.type === "note");
    expect(note?.actor).toBe("claude-code on engine");

    // What the board does: an epic, and a list of the whole board.
    const epic = await agent.call("create_epic", { workspacePath: folder, title: "Group", tasks: [other.id, made.id] });
    expect(epic.isError).toBe(false);
    expect(services.tasks.summary(other.id).parent).not.toBeNull();
    const listed = await agent.call("list_tasks", { workspacePath: folder });
    expect(listed.text).toContain("Not on this machine");
    expect(listed.text).toContain("Made on the machine");
  });

  it("sends the screenshots it names by path, and fetches a task's images to open them here", async () => {
    const { services, project, agent, home } = await working();
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const task = asOwner(() => services.tasks.create({ projectId: project.id, title: "With a picture", plan }));
    const shot = join(home, "shot.png");
    writeFileSync(shot, PNG);

    const updated = await agent.call("update_step", {
      task: task.id,
      step: "1.1",
      status: "done",
      images: [shot],
      captions: ["Phone width"],
    });
    expect(updated).toMatchObject({ isError: false });
    const [image] = services.attachments.forTask(task.id);
    expect(image).toMatchObject({ filename: "shot.png", mime: "image/png" });
    expect(planScreenshots(services.tasks.detail(task.id).phases)).toMatchObject([
      { id: image!.id, caption: "Phone width" },
    ]);
    const tooMany = await agent.call("update_step", {
      task: task.id,
      step: "1.1",
      images: [shot],
      captions: ["a", "b"],
    });
    expect(tooMany).toMatchObject({ isError: true });
    expect(tooMany.text).toContain("one caption per image");
    expect(services.attachments.forTask(task.id)).toHaveLength(1);

    const read = await agent.call("get_task", { task: task.id });
    const path = new RegExp(`(\\S+${image!.id}\\.png)`).exec(read.text)?.[1];
    expect(path).toBeDefined();
    expect(readFileSync(path!).equals(PNG)).toBe(true);
  });

  it("is asked to link its own session by its harness, which the runner names to Cortex", async () => {
    const { services, project, runner } = await working();
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const task = asOwner(() => services.tasks.create({ projectId: project.id, title: "Started here", plan }));
    const codex = await agentOn(runner, "codex-mcp-client", "codex-mcp-client/0.166.0");
    const started = await codex.call("move_task", { task: taskLabel(task), status: "in_progress" });
    const reminder = started.text.split("Link your work:")[1] ?? "";
    expect(reminder).toContain(`label: "Implementing ${taskLabel(task)}"`);
    expect(reminder).toContain('harness: "codex"');
    expect(reminder).not.toContain('harness: "claude-code"');
  });

  it("links its own session as one on this machine", async () => {
    const { services, project, agent, runner, folder } = await working();
    const task = asOwner(() => services.tasks.create({ projectId: project.id, title: "Linked", plan: undefined }));
    const sessionId = "0a54048e-6927-4cf7-b070-aea7cd3801cc";
    const linked = await agent.call("link", {
      task: taskLabel(task),
      agentSession: { harness: "claude-code", sessionId, cwd: folder, tmux: "theirs" },
      label: "Implementing",
    });
    expect(linked).toMatchObject({ isError: false });
    const link = services.tasks.detail(task.id).links.find((l) => l.kind === "agent_session");
    expect(link).toMatchObject({
      ref: { sessionId, machine: { id: runner.ctx.instanceId, name: "engine" } },
    });
    // The agent can't say which terminal it is in: only the runner can.
    expect((link as { ref: { tmux?: string } }).ref.tmux).toBeUndefined();
  });

  it("changes a task that runs on this machine on Cortex, which keeps no copy of it here", async () => {
    const { cortex, runner, machine, services, project, agent } = await working();
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const task = asOwner(() => services.tasks.create({ projectId: project.id, title: "Handed over", plan }));
    await cortex.ctx.integrations.fleetSync.handOver(task.id, machine.id, "user");
    const here = runner.ctx.services;
    expect(services.tasks.summary(task.id).hold).toMatchObject({
      machineId: machine.id,
    });
    expect(() => here.tasks.summary(task.id)).toThrow("Task not found");
    // get_task says where it runs, not that the machine orders its changes.
    const read = (await agent.call("get_task", { task: task.id })).text;
    expect(read).toContain(`Held by: ${machine.name} (the machine this task runs on`);
    expect(read).not.toContain("orders this task's changes");

    expect(await agent.call("update_step", { task: task.id, step: "1.1", status: "in_progress" })).toMatchObject({
      isError: false,
    });
    expect(services.tasks.detail(task.id).phases[0]!.steps[0]!.status).toBe("in_progress");

    // So is a call that names other tasks too.
    const other = asOwner(() =>
      services.tasks.create({
        projectId: project.id,
        title: "Elsewhere",
        plan,
      }),
    );
    const epic = await agent.call("create_epic", {
      projectId: project.id,
      title: "Both",
      tasks: [task.id, other.id],
    });
    expect(epic.isError).toBe(false);
    expect(services.tasks.summary(other.id).parent).not.toBeNull();
    // And a blocker.
    const blocked = await agent.call("update_task", {
      task: task.id,
      addBlockedBy: [other.id],
    });
    expect(blocked.isError).toBe(false);
    expect(services.tasks.summary(task.id).blockedBy.map((b) => b.id)).toEqual([other.id]);

    // A follow-up blocked by it is Cortex's, with Cortex's number, and nothing is made here.
    const before = here.tasks.summaries({}).length;
    const followUp = await agent.call("add_to_backlog", {
      projectId: project.id,
      title: "Follow-up",
      blockedBy: [task.id],
    });
    expect(followUp.isError).toBe(false);
    const made = services.tasks.summaries({ projectId: project.id }).find((t) => t.title === "Follow-up")!;
    expect(taskLabel(made)).toMatch(/^#\d+$/);
    expect(made.blockedBy.map((b) => b.id)).toEqual([task.id]);
    expect(here.tasks.summaries({})).toHaveLength(before);
  });

  it("has the task its agent starts, from Planned or Backlog, or straight to Review", async () => {
    const { machine, services, project, agent } = await working();
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const make = (title: string) => asOwner(() => services.tasks.create({ projectId: project.id, title, plan }));
    const starts = [
      ["planned", "in_progress"],
      ["backlog", "in_progress"],
      ["planned", "review"],
    ] as const;
    for (const [from, to] of starts) {
      const { id } = make(`${from} to ${to}`);
      asOwner(() => services.tasks.move(id, { status: from }, "user"));
      const moved = await agent.call("move_task", { task: id, status: to });
      expect(moved).toMatchObject({ isError: false });
      expect(moved.text).toContain("engine has it now");
      expect(services.tasks.summary(id)).toMatchObject({
        status: to,
        hold: { machineId: machine.id },
        ranOn: { machineId: machine.id },
      });
    }
  });

  it("makes a task with its T3 Code thread, on this machine whether named by ref or by id", async () => {
    const { services, project, agent, runner } = await working();
    const environmentId = "env-here";
    const named = { environmentId, threadId: "c7b4f7f1-4a40-4c7e-9a11-1ad3a1f0b1a2" };
    const byId = "5f0d1c2b-63a8-4f7e-8b3c-2d9e6a7f8c90";
    // This machine's T3 Code knows the bare id, as it would with T3 Code running here.
    const resolve = runner.ctx.integrations.resolveLinkInput.bind(runner.ctx.integrations);
    vi.spyOn(runner.ctx.integrations, "resolveLinkInput").mockImplementation(async (input, opts) =>
      input.value === byId
        ? {
            input: {
              t3Thread: { environmentId, threadId: byId, machine: { id: runner.ctx.instanceId, name: "engine" } },
            },
          }
        : resolve(input, opts),
    );
    const here = { id: runner.ctx.instanceId, name: "engine" };
    const threadOf = (title: string) => {
      const made = services.tasks.summaries({ projectId: project.id }).find((t) => t.title === title)!;
      return services.tasks.detail(made.id).links.find((l) => l.kind === "t3_thread")?.ref;
    };

    expect(
      await agent.call("add_to_backlog", { projectId: project.id, title: "By ref", t3Thread: named }),
    ).toMatchObject({ isError: false });
    expect(threadOf("By ref")).toMatchObject({ ...named, machine: here });
    const byValue = await agent.call("add_to_backlog", { projectId: project.id, title: "By id", links: [byId] });
    expect(byValue).toMatchObject({ isError: false });
    expect(byValue.text).not.toContain("Not linked");
    expect(threadOf("By id")).toMatchObject({ environmentId, threadId: byId, machine: here });
  });

  it("is offered Cortex's own tools and fields, which reach it as the agent sent them", async () => {
    const { agent, project } = await working();
    const { tools } = await agent.client.listTools();
    const add = tools.find((t) => t.name === "add_to_backlog")!;
    expect(Object.keys(add.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["projectId", "cameFrom"]));
    // Not in the list, as it is seldom used, and answered all the same.
    expect(tools.map((t) => t.name)).not.toContain("get_automation");
    expect(await agent.call("get_automation")).toMatchObject({ isError: false });

    const made = await agent.call("add_to_backlog", { projectId: project.id, title: "From mail", cameFrom: "email" });
    expect(made.isError).toBe(false);
    expect((await agent.call("get_task", { task: "#1" })).text).toContain("from an email");
  });

  it("is refused while Cortex can't be reached, saying where and since when, and nothing waits", async () => {
    const { cortex, runner, agent, project } = await working();
    // What the machine calls itself (its host's name, unless the user named it), not Cortex's name for it.
    const here = runner.ctx.services.settings.get().machineName;
    await cortex.close();
    const refused = await agent.call("add_to_backlog", { projectId: project.id, title: "Lost" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^UNAVAILABLE: .* at http:\/\/127\.0\.0\.1:\d+ can't be reached from (.+) since /);
    expect(refused.text).toContain(`can't be reached from ${here} since `);
    // Nothing waits on the machine to be sent later.
    expect(runner.ctx.services.tasks.summaries({})).toHaveLength(0);
  });

  it("moves a task to the project of another folder here, by that folder's git remote", async () => {
    const { services, project, agent, home } = await working();
    const other = services.projects.create({ title: "Other", repository: "github.com/acme/other" });
    const elsewhere = join(home, "other");
    mkdirSync(elsewhere);
    git(elsewhere, "init", "--quiet");
    git(elsewhere, "remote", "add", "origin", "git@github.com:acme/other.git");
    const task = asOwner(() => services.tasks.create({ projectId: project.id, title: "Moving", plan: undefined }));

    const moved = await agent.call("update_task", { task: task.id, moveToWorkspacePath: elsewhere });
    expect(moved).toMatchObject({ isError: false });
    expect(services.tasks.summary(task.id).projectId).toBe(other.id);
  });

  it("files a task from a folder with no git remote in that folder's project on this machine, not General", async () => {
    const { cortex, runner, services, machine, agent, home } = await working();
    services.projects.ensureGeneral();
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

  it("has start_task_thread answered by Cortex, and is told a review needs the task on a machine", async () => {
    const { services, project, agent } = await working();
    const task = asOwner(() => services.tasks.create({ projectId: project.id, title: "Reviewed", plan: undefined }));

    const thread = await agent.call("start_task_thread", { task: task.id });
    expect(thread.isError).toBe(true);
    // Passed on like any call: Cortex answers it, here with the user's opt-in it waits for.
    expect(thread.text).toContain("hasn't let agents start or message T3 Code threads");
    // Cortex answers it: a task that runs on no machine has no code for a reviewer to read yet.
    const review = await agent.call("start_review", { task: task.id });
    expect(review.isError).toBe(true);
    expect(review.text).toContain("runs on none yet");
    expect(review.text).toContain("(a session, or Sail)");
  });

  it("opens a review round on Cortex for a task that runs on this machine", async () => {
    const { cortex, services, project, agent, machine } = await working();
    const plan = {
      phases: [{ title: "Build", steps: [{ title: "Write it" }] }],
    };
    const task = asOwner(() => services.tasks.create({ projectId: project.id, title: "Reviewed", plan }));
    await cortex.ctx.integrations.fleetSync.handOver(task.id, machine.id, "user");
    const review = await agent.call("start_review", { task: task.id });
    expect(review).toMatchObject({ isError: false });
    expect(services.reviews.list(task.id)).toMatchObject([{ round: 1, status: "pending" }]);
    // The loop's reviewer, on the machine too, submits there to Cortex's round.
    const findings = [{ severity: "minor", title: "Name it better" }];
    expect(await agent.call("submit_review", { task: task.id, round: 1, findings })).toMatchObject({ isError: false });
    expect(services.reviews.list(task.id)).toMatchObject([{ round: 1, status: "submitted" }]);
  });

  it("says a call may have been made when Cortex got it and its answer was lost", async () => {
    const { services, project, agent, runner } = await working();
    const outward = runner.ctx.outward!;
    const ask = outward.ask.bind(outward);
    // The call's own answer: the ask before it, for which board it is, changes nothing.
    vi.spyOn(outward, "ask").mockImplementation(async (...args: Parameters<typeof ask>) => {
      const answer = await ask(...args);
      if (args[1] !== "callTool") return answer;
      throw new CortexUnreachableError("the connection closed before it answered", true);
    });

    const lost = await agent.call("add_to_backlog", { projectId: project.id, title: "Made once" });
    expect(lost.isError).toBe(true);
    expect(lost.text).toMatch(/^UNAVAILABLE: .* got this call, but its answer was lost .* so it may have been made/);
    // It was made: the agent is told to look before it calls again.
    expect(services.tasks.summaries({ projectId: project.id }).map((t) => t.title)).toEqual(["Made once"]);
  });

  it("takes the terminal a session links from only once Cortex has the link", async () => {
    const { services, project, agent, runner, folder } = await working();
    const task = asOwner(() => services.tasks.create({ projectId: project.id, title: "Linked", plan: undefined }));
    const { interactive } = runner.ctx.integrations.runnerHost;
    const found = vi.spyOn(interactive, "terminalFor").mockReturnValue("aboard-term");
    const outward = runner.ctx.outward!;
    const ask = outward.ask.bind(outward);
    // The call itself is made on Cortex, and its answer lost; the ask for which task the reference names isn't.
    const lost = vi.spyOn(outward, "ask").mockImplementation(async (...args: Parameters<typeof ask>) => {
      const answer = await ask(...args);
      if (args[1] !== "callTool") return answer;
      throw new CortexUnreachableError("the connection closed before it answered", true);
    });
    const link = {
      task: taskLabel(task),
      agentSession: {
        harness: "codex",
        sessionId: "5b6c7d8e-2a43-4c55-9d3a-6f2c1e7d8a90",
        cwd: folder,
        launch: "0123456789abcdef01",
      },
    };

    // The answer is lost, the second time too: the terminal is only looked up, so the call can be made again.
    expect(await agent.call("link", link)).toMatchObject({ isError: true });
    expect(found.mock.calls.map(([, opts]) => opts)).toEqual([{ keep: true }]);
    lost.mockRestore();

    // Answered: looked up again, then taken.
    expect(await agent.call("link", link)).toMatchObject({ isError: false });
    expect(found.mock.calls.map(([, opts]) => opts)).toEqual([{ keep: true }, { keep: true }, undefined]);
    // Matched on the task Cortex says the reference names, not on the reference itself.
    expect(found.mock.calls.every(([asked]) => asked.taskId === task.id)).toBe(true);
    const linked = services.tasks.detail(task.id).links.find((l) => l.kind === "agent_session");
    expect((linked as { ref: { tmux?: string } }).ref.tmux).toBe("aboard-term");
  });
});
