import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { createTestHarness } from "../../test/harness.ts";

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

async function setup(options: Parameters<typeof createBoardAndRunner>[0] = {}) {
  const pair = await createBoardAndRunner(options);
  stops.push(pair.stop);
  const { board } = pair;
  const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
  const task = board.services.tasks.create({
    projectId: project.id,
    title: "Ship the thing",
    description: "All of it",
    labels: ["backend"],
    plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }, { title: "Test it" }] }] },
  });
  return { ...pair, project, task };
}

describe("handing a task to a machine", () => {
  it("gives the machine a working copy under the board's ids and records who holds it", async () => {
    const { board, runner, machine, task, cloned } = await setup({
      remotes: { "/work/app": "git@github.com:acme/app.git" },
    });
    board.services.tasks.addNote(task.id, "Start with the parser", "user");
    const held = await board.integrations.machineSync.handOver(task.id, machine.id, "user");

    expect(held.hold).toMatchObject({ machineId: machine.id, machineName: "engine", waiting: 0 });
    expect(cloned).toEqual([
      { url: "git@github.com:acme/app.git", dir: expect.stringContaining("github.com-acme-app") },
    ]);
    const copy = runner.services.tasks.detail(task.id);
    expect(copy).toMatchObject({
      number: task.number,
      title: "Ship the thing",
      description: "All of it",
      status: "planned",
    });
    expect(copy.labels).toEqual(["backend"]);
    expect(copy.phases[0]?.steps.map((s) => s.id)).toEqual(task.phases[0]?.steps.map((s) => s.id));
    expect(copy.events.some((e) => e.type === "note" && e.payload.text === "Start with the parser")).toBe(true);
    expect(runner.services.workingCopies.role(task.id)).toBe("held");
    expect(runner.services.projects.get(copy.projectId).title).toBe("App");
  });

  it("applies what an agent does on the machine, live and in order", async () => {
    const { board, runner, machine, task, sync } = await setup();
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    board.events.length = 0;

    const step = task.phases[0]!.steps[0]!;
    runner.services.tasks.move(task.id, { status: "in_progress" }, "claude");
    runner.services.plans.updateStep(step.id, { status: "done", notes: "Parser first" }, "claude");
    runner.services.tasks.addNote(task.id, "Halfway", "claude");
    const result = await sync();

    expect(result.applied).toBe(3);
    const now = board.services.tasks.detail(task.id);
    expect(now.status).toBe("in_progress");
    expect(now.phases[0]?.steps[0]).toMatchObject({ status: "done", notes: "Parser first" });
    expect(now.lastNote).toMatchObject({ text: "Halfway", actor: "claude" });
    expect(now.events.filter((e) => e.type === "status_changed").map((e) => e.actor)).toEqual(["claude"]);
    // The browser hears of it as of any local change.
    expect(board.events.some((e) => e.type === "task.upserted" && e.task.id === task.id)).toBe(true);
  });

  it("clones nothing for a board's own runner from a URL that isn't a repository on a host", async () => {
    const { runner } = await setup();
    const { checkouts } = runner.integrations.runnerHost;
    for (const remoteUrl of ["ext::sh@evil:run", "--upload-pack=x@evil:run"]) {
      await expect(checkouts.ensure({ id: "p", title: "P", remote: "evil/run", remoteUrl })).rejects.toThrow(
        /isn't a repository URL/,
      );
    }
  });

  it("takes a task back with its last changes, and the machine drops its copy", async () => {
    const { board, runner, machine, task } = await setup();
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    runner.services.tasks.move(task.id, { status: "review" }, "claude");

    const back = await board.integrations.machineSync.release(task.id, {}, "user");
    expect(back?.hold).toBeNull();
    expect(back?.status).toBe("review");
    expect(back?.events.map((e) => e.type)).toContain("released");
    expect(runner.services.workingCopies.role(task.id)).toBeNull();
    expect(() => runner.services.tasks.detail(task.id)).toThrow(/not found/i);
  });

  it("clones a project's repository once, and knows it by its remote whatever the paths", async () => {
    const { board, runner, machine, project, task, cloned } = await setup({
      remotes: { "/work/app": "https://github.com/Acme/App.git" },
    });
    const second = board.services.tasks.create({ projectId: project.id, title: "And another" });
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    await board.integrations.machineSync.handOver(second.id, machine.id, "user");

    expect(cloned).toHaveLength(1);
    const there = runner.services.projects.get(runner.services.tasks.summary(second.id).projectId);
    // The runner's own folder under its data dir, not the board's path.
    expect(there.workspaceRoot).toBe(cloned[0]?.dir);
    expect(there.workspaceRoot).not.toBe("/work/app");
    expect(runner.services.tasks.summary(task.id).projectId).toBe(there.id);
  });

  it("refuses a project that isn't set up on the machine, and hands nothing over", async () => {
    const { board, runner, machine, task, cloned } = await setup({
      remotes: { "/work/app": "git@github.com:acme/app.git" },
      autoSetUp: false,
    });
    await expect(board.integrations.machineSync.handOver(task.id, machine.id, "user")).rejects.toThrow(
      "App isn't set up on engine: choose its folder there under Settings › Machines › engine › Projects",
    );
    // Nothing is cloned for the user (ADR 0019).
    expect(cloned).toEqual([]);
    expect(board.services.tasks.summary(task.id).hold).toBeNull();
    expect(runner.services.workingCopies.role(task.id)).toBeNull();
  });

  it("refuses a project whose folder on the machine is gone", async () => {
    const { board, runner, machine, task } = await setup({
      remotes: { "/work/app": "git@github.com:acme/app.git" },
      autoSetUp: false,
    });
    const project = {
      id: task.projectId,
      title: "App",
      remote: "github.com/acme/app",
      remoteUrl: "git@github.com:acme/app.git",
    };
    runner.services.workingCopies.setCheckout(project, "/nowhere/app");
    await expect(board.integrations.machineSync.handOver(task.id, machine.id, "user")).rejects.toThrow(
      "App's folder on engine, /nowhere/app, isn't there any more",
    );
    expect(runner.services.workingCopies.role(task.id)).toBeNull();
  });

  it("hands over a project with no repository, which needs no folder", async () => {
    const { board, runner, machine, task } = await setup({ autoSetUp: false });
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    expect(runner.services.workingCopies.role(task.id)).toBe("held");
  });

  it("refuses a hand-over from a board that doesn't set projects up, saying to update it", async () => {
    const { board, machine, task } = await setup({ remotes: { "/work/app": "git@github.com:acme/app.git" } });
    const request = board.services.holds.prepare(task.id, machine.id, {
      remote: "github.com/acme/app",
      remoteUrl: "git@github.com:acme/app.git",
    });
    const { checkouts: _checkouts, ...older } = request;
    const res = await board.integrations.machines.request(machine.id, "/machine/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(older),
    });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("The board is older than engine's runner");
  });

  it("refuses to hand a task to a runner too old to have projects set up, sending it nothing", async () => {
    const { board, runner, machine, task, net } = await setup({
      remotes: { "/work/app": "git@github.com:acme/app.git" },
    });
    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const body = (await res.json()) as { capabilities: string[] };
      return Response.json({ ...body, capabilities: body.capabilities.filter((c) => c !== "checkouts") });
    };
    await board.integrations.machines.check(machine.id);
    await expect(board.integrations.machineSync.handOver(task.id, machine.id, "user")).rejects.toThrow(
      "engine runs a version that clones projects by itself; update it first",
    );
    expect(runner.services.workingCopies.role(task.id)).toBeNull();
  });

  it("names the clone's folder from the URL it clones, whatever the request calls the repository", async () => {
    const { runner, cloned } = await setup();
    const { checkouts } = runner.integrations.runnerHost;
    const dir = await checkouts.ensure({
      id: "p",
      title: "P",
      remote: "../..",
      remoteUrl: "git@github.com:acme/app.git",
    });
    expect(dir).toMatch(/[/\\]github\.com-acme-app$/);
    expect(cloned.at(-1)).toEqual({ url: "git@github.com:acme/app.git", dir });
  });

  it("isn't recorded when the task changed while it was on its way, a link included", async () => {
    const { board, machine, task } = await setup();
    const sent = board.services.holds.prepare(task.id, machine.id, null);
    // A link doesn't stamp the task, and the machine's copy doesn't have it.
    board.services.links.add(task.id, { value: "https://example.com/spec" }, "user");
    expect(() => board.services.holds.confirm(task.id, machine.id, sent.state, 0, "user")).toThrow(
      /changed while it was being handed over/,
    );
    expect(board.services.tasks.summary(task.id).hold).toBeNull();
  });

  it("refuses what can't be handed over", async () => {
    const { board, machine, project, task } = await setup();
    const epic = board.services.tasks.create({ projectId: project.id, title: "Big", kind: "epic" });
    const manual = board.services.tasks.create({ projectId: project.id, title: "Sign off", manual: true });
    const handOver = (id: string) => board.integrations.machineSync.handOver(id, machine.id, "user");
    await expect(handOver(epic.id)).rejects.toThrow(/is an epic/);
    await expect(handOver(manual.id)).rejects.toThrow(/manual task/);
    await handOver(task.id);
    await expect(handOver(task.id)).rejects.toThrow(/already held by engine/);
  });
});

describe("a held task in an epic the board closes", () => {
  it("is closed on the machine too, as won't do with the epic", async () => {
    const { board, runner, machine, project, task, sync } = await setup();
    const epic = board.services.tasks.create({ projectId: project.id, title: "Big", kind: "epic" });
    board.services.tasks.update(task.id, { epicId: epic.id }, "user");
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");

    board.services.tasks.close(epic.id, { resolution: "wont_do" }, "user");
    expect(board.services.tasks.summary(task.id)).toMatchObject({ status: "done", resolution: "wont_do" });
    expect(board.services.tasks.summary(task.id).hold?.waiting).toBe(1);
    await sync();
    await sync();

    expect(runner.services.tasks.summary(task.id)).toMatchObject({ status: "done", resolution: "wont_do" });
    const closed = board.services.tasks.detail(task.id).events.find((e) => e.type === "closed");
    expect(closed?.payload).toMatchObject({ resolution: "wont_do", withEpic: epic.number });
    expect(board.services.tasks.summary(epic.id)).toMatchObject({ status: "done", resolution: "wont_do" });
    expect(board.services.tasks.summary(task.id).hold?.waiting).toBe(0);
  });
});

describe("a held task and backups", () => {
  it("leaves who holds it out of the backup, so a restore brings back a task the board holds itself", async () => {
    const { board, machine, task } = await setup();
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    board.services.tasks.addNote(task.id, "Waiting for the machine", "user");

    const dump = board.services.backup.dump();
    const text = JSON.stringify(dump);
    expect(text).not.toContain(machine.id);
    expect(text).not.toContain("task_holds");
    expect(text).not.toContain("held_edits");
    expect(dump.tasks.find((b) => b.task.id === task.id)?.task).not.toHaveProperty("hold");
  });

  it("can't be moved to another board while a machine holds it", async () => {
    const { board, machine, project, task } = await setup();
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    expect(board.services.backup.busyTaskIds()).toContain(task.id);

    const other = createTestHarness();
    const there = other.services.projects.create({ title: "App" });
    const [moved] = other.services.backup.importTasks(board.services.backup.dump(), [task.id], {
      mode: "move",
      projectMap: { [project.id]: there.id },
      source: { folder: "desk", instanceId: board.instanceId },
      machineName: "laptop",
      info: { remotes: {}, busyTaskIds: board.services.backup.busyTaskIds() },
      remotes: new Map(),
      attachmentsFrom: null,
      actor: "user",
    });
    expect(moved).toMatchObject({
      ok: false,
      error: expect.stringMatching(/or a machine held it, at desk's last backup/),
    });
    expect(() => other.services.tasks.detail(task.id)).toThrow(/not found/i);
  });

  it("restores a machine-numbered task by its own number, never the board's task of the same digits", () => {
    const h = createTestHarness();
    const project = h.services.projects.create({ title: "App" });
    const own = h.services.tasks.create({ projectId: project.id, title: "The board's #1" });
    const made = h.services.tasks.create(
      { projectId: project.id, title: "The machine's #E1" },
      { number: { prefix: "E", number: 1 } },
    );
    expect(own.number).toBe(1);
    const dump = h.services.backup.dump();
    h.services.tasks.delete([made.id], {}, "user");
    h.services.tasks.purge([made.id], "user");

    expect(h.services.backup.diff(dump).tasks.map((t) => t.number)).toEqual(["E1"]);
    expect(h.services.backup.restoreTask(dump, "E1", { actor: "user" })).toEqual({ taskId: made.id, number: "E1" });
    expect(h.services.tasks.summary(made.id)).toMatchObject({ number: 1, numberPrefix: "E" });
    expect(h.services.tasks.summary(own.id).title).toBe("The board's #1");
    // And the other way round: the board's #1 is still on the board, so restoring it is refused.
    expect(() => h.services.backup.restoreTask(dump, 1, { actor: "user" })).toThrow(/still on the board/);
  });
});

describe("the log lines of a hand-over", () => {
  /** Both sides' info lines: the board's through its logger, the runner's through the console it shares here. */
  async function logged() {
    const board: string[] = [];
    const runner: string[] = [];
    const spy = vi.spyOn(console, "info").mockImplementation((line: string) => void runner.push(line));
    stops.push(() => spy.mockRestore());
    const pair = await setup({
      remotes: { "/work/app": "git@github.com:acme/app.git" },
      board: { log: { warn: () => {}, info: (line: string) => board.push(line) } },
    });
    return { ...pair, lines: { board, runner } };
  }

  it("says on both sides who has the task, from hand-over to take-back", async () => {
    const { board, machine, task, lines } = await logged();
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    await board.integrations.machineSync.release(task.id, {}, "user");

    const label = `#${task.number}`;
    expect(lines.board).toEqual(
      expect.arrayContaining([
        expect.stringMatching(new RegExp(`^\\[machines\\] handed ${label} to engine \\(its log at \\d+\\)$`)),
        `[machines] took ${label} back from engine`,
      ]),
    );
    expect(lines.runner).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          new RegExp(`^\\[machines\\] holding ${label} of App \\(planned\\), in .*github\\.com-acme-app; log at \\d+$`),
        ),
        expect.stringMatching(new RegExp(`^\\[machines\\] gave ${label} back to the board; log at \\d+$`)),
      ]),
    );
  });

  it("says nothing on either side while the board polls a machine with nothing new", async () => {
    const { board, machine, task, sync, lines } = await logged();
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    await sync();
    expect(lines.runner).toContainEqual(expect.stringMatching(/^\[machines\] .+ is reading the log \(from entry 0\)$/));
    lines.board.length = 0;
    lines.runner.length = 0;

    for (let i = 0; i < 10; i++) await sync();
    expect(lines.board).toEqual([]);
    expect(lines.runner).toEqual([]);
  });

  it("says once that a machine's log can't be read, and once that it can again", async () => {
    const { board, net, lines } = await logged();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    stops.push(() => vi.useRealTimers());
    net.up = false;
    board.integrations.machineSync.start();
    stops.push(() => board.integrations.machineSync.stop());
    // Rounds fail and back off: 2s, 4s, 8s, 16s, 30s.
    await vi.advanceTimersByTimeAsync(70_000);
    net.up = true;
    await vi.advanceTimersByTimeAsync(40_000);
    board.integrations.machineSync.stop();
    await vi.advanceTimersByTimeAsync(20_000);

    const down = lines.board.filter((line) => line.includes("can't read engine's log"));
    const back = lines.board.filter((line) => line.includes("reading engine's log again"));
    expect(down).toEqual([expect.stringMatching(/^\[machines\] can't read engine's log, retrying with backoff: /)]);
    expect(back).toEqual([expect.stringMatching(/ again after \S+ \(\d+ failed rounds\)$/)]);
  });

  it("says when the board polls again after a gap, once", async () => {
    const { sync, lines } = await logged();
    await sync();
    const away = Date.now() + 4 * 3_600_000 + 3 * 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(away);
    try {
      await sync();
      await sync();
    } finally {
      clock.mockRestore();
    }
    const back = lines.runner.filter((line) => line.includes(" is back after "));
    expect(back).toEqual([expect.stringMatching(/ is back after 4h 3m \(from entry \d+\)$/)]);
  });
});
