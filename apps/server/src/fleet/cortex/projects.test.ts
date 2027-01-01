import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLONE_PROJECT_OPERATION, fleetProjectT3Path } from "@repo/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { testEnv } from "../../test/gitEnv.ts";
import { SERVER_WAIT } from "../../test/timeouts.ts";
import { fakeMachineT3 } from "../../test/fakeT3Socket.ts";
import type { createTestHarness } from "../../test/harness.ts";
import { asOwner } from "../../test/signIn.ts";
import { defineOperation, type MachineOperation } from "../runner/operations.ts";
import { leaveUnplaced } from "../../test/unplaced.ts";

// A project's folder on a machine, end to end (ADR 0019): the board's Projects view and Set up, the runner's checks
// and record, and the hand-over that needs it.

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args],
    {
      cwd,
      env: testEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

function repo(dir: string, url: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet");
  git(dir, "remote", "add", "origin", url);
  writeFileSync(join(dir, "README.md"), "hi\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "--quiet", "-m", "first");
  return dir;
}

let home: string;
beforeAll(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "machine-projects-")));
  repo(join(home, "Projects", "app"), "git@github.com:acme/app.git");
  repo(join(home, "Projects", "app-next"), "https://github.com/acme/app.git");
  repo(join(home, "Projects", "other"), "https://github.com/acme/other.git");
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** A run of Sail going on the runner for its project `projectId`, as one the board sent there is recorded. */
const runningFor = (runner: ReturnType<typeof createTestHarness>, projectId: string) => {
  const run = runner.services.sail.record({
    automation: "review_prs",
    candidate: { dedupeKey: `run:${projectId}`, summary: "review", projectId },
    dryRun: false,
  })!;
  runner.services.sail.start(run.id);
  return run;
};

/** A fake clone of acme/app that makes a real repository where the board asked, as `git clone` would. */
const fakeClone = defineOperation({
  spec: CLONE_PROJECT_OPERATION,
  run: ({ args, update }) => {
    update({ progress: "Receiving objects:  50% (1/2)" });
    repo(args.path.replace(/^~/, home), "https://github.com/acme/app.git");
    return Promise.resolve({ path: args.path });
  },
});

async function setup(options: Parameters<typeof createBoardAndRunner>[0] = {}, clone: MachineOperation = fakeClone) {
  const pair = await createBoardAndRunner({
    autoSetUp: false,
    runner: { runnerHost: { home: () => home, operations: [clone] } },
    ...options,
  });
  stops.push(pair.stop);
  const { board } = pair;
  const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  board.services.projects.create({ title: "Notes" });
  const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it" }));
  const projects = board.integrations.machineProjects;
  return { ...pair, project, task, projects };
}

describe("a project's folder on a machine", () => {
  it("is not set up until the user chooses one, and a task's work there uses the folder chosen", async () => {
    const { board, runner, machine, project, task, projects } = await setup();
    // Only projects with a repository are listed: one with none needs no folder.
    expect((await projects.view(machine.id)).projects).toMatchObject([
      { projectId: project.id, title: "App", remote: "github.com/acme/app", state: "not-set-up", path: null },
    ]);
    expect((await projects.suggestions(machine.id, project.id)).sort()).toEqual([
      "~/Projects/app",
      "~/Projects/app-next",
    ]);
    expect(await projects.check(machine.id, project.id, "~/Projects/other")).toMatchObject({
      ok: false,
      error: "~/Projects/other is a clone of github.com/acme/other, not github.com/acme/app",
    });
    // A dry run changes nothing.
    expect(await projects.check(machine.id, project.id, "~/Projects/app")).toMatchObject({ ok: true, branch: "main" });
    expect(runner.services.workingCopies.checkouts()).toEqual([]);

    await projects.set(machine.id, project.id, "~/Projects/app");
    expect((await projects.view(machine.id)).projects[0]).toMatchObject({ state: "ready", path: "~/Projects/app" });

    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    // The machine keeps no copy (ADR 0042): the task comes with its work, and is the project's there.
    const carried = await board.integrations.remoteWork.carried(task.id, machine.id);
    const there = runner.services.projects.get((await runner.services.workingCopies.carried(carried)).projectId);
    expect(there.workspaceRoot).toBe(join(home, "Projects", "app"));
  });

  it("moves the project to another folder, never making a second one, and refuses while Sail runs something of it", async () => {
    const { runner, machine, project, projects } = await setup();
    await projects.set(machine.id, project.id, "~/Projects/app");
    const first = runner.services.workingCopies.projectFor({
      id: project.id,
      title: "",
      remote: null,
      remoteUrl: null,
    })!;

    const run = runningFor(runner, first.id);
    await expect(projects.set(machine.id, project.id, "~/Projects/app-next")).rejects.toThrow(
      "Sail is running something for App on engine; choose another folder once it ends",
    );

    runner.services.sail.finish(run.id, { status: "succeeded", summary: "done" });
    // What it was matched to in T3 Code there was the old folder's.
    runner.services.projects.setT3Project(first.id, "t3-old-folder");
    await projects.set(machine.id, project.id, "~/Projects/app-next");
    const moved = runner.services.workingCopies.projectFor({
      id: project.id,
      title: "",
      remote: null,
      remoteUrl: null,
    })!;
    expect(moved.id).toBe(first.id);
    expect(moved.workspaceRoot).toBe(join(home, "Projects", "app-next"));
    expect(moved.t3ProjectId).toBeNull();
    expect(runner.services.projects.list().filter((p) => p.title === "App")).toHaveLength(1);
  });

  it("takes over a project an agent made at that folder on the machine, naming it the board's", async () => {
    const { runner, machine, project, projects } = await setup();
    const folder = join(home, "Projects", "app");
    const made = runner.services.projects.create({ title: "app", workspaceRoot: folder });
    runner.db
      .prepare("INSERT INTO copied_projects (project_id, board_id, remote, remote_url) VALUES (?, NULL, ?, ?)")
      .run(made.id, "github.com/acme/app", "git@github.com:acme/app.git");

    await projects.set(machine.id, project.id, "~/Projects/app");
    expect((await projects.view(machine.id)).projects[0]).toMatchObject({ state: "ready", path: "~/Projects/app" });
    expect(runner.services.workingCopies.boardProjectId(made.id)).toBe(project.id);
    expect(runner.services.projects.list().filter((p) => p.workspaceRoot === folder)).toHaveLength(1);
  });

  it("moves a project onto a folder where an agent already made one, which becomes the board's", async () => {
    const { runner, machine, project, projects } = await setup();
    await projects.set(machine.id, project.id, "~/Projects/app-next");
    const folder = join(home, "Projects", "app");
    const made = runner.services.projects.create({ title: "app", workspaceRoot: folder });

    await projects.set(machine.id, project.id, "~/Projects/app");
    expect(runner.services.workingCopies.boardProjectId(made.id)).toBe(project.id);
    expect((await projects.view(machine.id)).projects[0]).toMatchObject({ state: "ready", path: "~/Projects/app" });
  });

  it("refuses a folder that is another of the board's projects there", async () => {
    const { board, runner, machine, project, projects } = await setup();
    // A project keyed by that folder on the machine (cortex.md#projects-by-machine-and-folder), which work on one of
    // its tasks has made the runner's.
    const folder = join(home, "Projects", "app");
    const there = board.services.projects.create({ title: "There", onMachine: { machineId: machine.id, folder } });
    const task = asOwner(() => board.services.tasks.create({ projectId: there.id, title: "Work there" }));
    await runner.services.workingCopies.carried(await board.integrations.remoteWork.carried(task.id, machine.id));
    await expect(projects.set(machine.id, project.id, "~/Projects/app")).rejects.toThrow(
      "That folder is already the checkout of another project on engine",
    );
  });

  it("makes a project of its own for a clone inside a folder another of the runner's projects is rooted at", async () => {
    const { runner, machine, project, projects } = await setup();
    const outer = runner.services.projects.create({ title: "Everything", workspaceRoot: join(home, "Projects") });

    await projects.set(machine.id, project.id, "~/Projects/app");
    const mine = runner.services.workingCopies.projectFor({
      id: project.id,
      title: "",
      remote: null,
      remoteUrl: null,
    })!;
    expect(mine.id).not.toBe(outer.id);
    expect(mine.workspaceRoot).toBe(join(home, "Projects", "app"));
    expect(runner.services.projects.get(outer.id)).toMatchObject({
      title: "Everything",
      workspaceRoot: join(home, "Projects"),
    });
    expect(runner.services.workingCopies.boardProjectId(outer.id)).toBeNull();
  });
});

// Run on checks the machine first (docs/features/fleet.md#choosing-the-machine): a machine known not to
// have the project's folder can't be chosen until it is set up there; one that can't say can.
describe("choosing a machine for a project's tasks", () => {
  const choose = () => setup();

  it("refuses a machine the project isn't set up on, for a task and for the project, until it is", async () => {
    const { board, machine, project, task, projects } = await choose();
    const s = board.services;
    leaveUnplaced(s, project.id);
    expect(() => s.tasks.setRunOn(task.id, machine.id, "user")).toThrow("App isn't set up on engine: set it up first");
    expect(() => s.projects.update(project.id, { runOn: machine.id })).toThrow(
      "App isn't set up on engine: set it up first",
    );
    expect(s.tasks.summary(task.id).runOn).toBeNull();

    await projects.set(machine.id, project.id, "~/Projects/app");
    expect(s.tasks.setRunOn(task.id, machine.id, "user").runOn).toBe(machine.id);
    expect(s.projects.update(project.id, { runOn: machine.id }).runOn).toBe(machine.id);
  });
});

describe("a project's folder on a machine, in that machine's T3 Code", () => {
  const withT3 = async () => {
    const t3 = fakeMachineT3();
    stops.push(() => rmSync(t3.t3Home, { recursive: true, force: true }));
    const pair = await setup({
      runnerT3Home: t3.t3Home,
      runner: { runnerHost: { home: () => home, operations: [fakeClone] }, ...t3.overrides },
    });
    pair.runner.services.settings.update({ t3Token: "tok" });
    await pair.projects.set(pair.machine.id, pair.project.id, "~/Projects/app");
    const copy = () =>
      pair.runner.services.workingCopies.projectFor({ id: pair.project.id, title: "", remote: null, remoteUrl: null })!;
    return { ...pair, t3, copy };
  };

  it("refuses an Add whose project isn't the one in the path", async () => {
    const { board, machine, project } = await withT3();
    const res = await board.integrations.fleet.request(machine.id, fleetProjectT3Path("someone-else"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        project: { id: project.id, title: "App", remote: "github.com/acme/app", remoteUrl: null },
      }),
    });
    expect(res.status).toBe(400);
  });
});

describe("forgetting a project's folder on a machine", () => {
  const rootedAt = (runner: {
    services: { projects: { list(): Array<{ id: string; workspaceRoot: string | null }> } };
  }) => runner.services.projects.list().filter((p) => p.workspaceRoot === join(home, "Projects", "app"));

  it("forgets the mapping and the machine's project, and an unknown one is nothing to forget", async () => {
    const { machine, runner, project, projects } = await setup();
    await projects.set(machine.id, project.id, "~/Projects/app");
    expect(rootedAt(runner)).toHaveLength(1);

    expect(await projects.forget(machine.id, project.id)).toBeNull();
    expect(runner.services.workingCopies.checkouts()).toEqual([]);
    expect(rootedAt(runner)).toEqual([]);
    // The board's report is read again, so the project reads as not set up there.
    expect(projects.state(machine.id, project.id)).toBe("not-set-up");

    expect(await projects.forget(machine.id, project.id)).toBeNull();
    expect(await projects.forget(machine.id, "no-such-project")).toBeNull();
  });

  it("keeps the folder while Sail runs something of the project there, and says so", async () => {
    const { machine, runner, project, projects } = await setup();
    await projects.set(machine.id, project.id, "~/Projects/app");
    runningFor(runner, rootedAt(runner)[0]!.id);

    expect(await projects.forget(machine.id, project.id)).toBe(
      "Sail is running something for App on engine, so it keeps the project's folder for now",
    );
    expect(runner.services.workingCopies.checkouts()).toMatchObject([{ boardId: project.id }]);
    expect(rootedAt(runner)).toHaveLength(1);
  });

  it("forgets it on each machine that had it once the project is deleted on the board", async () => {
    const { board, machine, runner, project, projects } = await setup();
    await projects.set(machine.id, project.id, "~/Projects/app");

    board.services.projects.delete(project.id);
    await vi.waitFor(() => expect(rootedAt(runner)).toEqual([]), SERVER_WAIT);
    expect(runner.services.workingCopies.checkouts()).toEqual([]);
    expect(projects.state(machine.id, project.id)).toBe("not-set-up");
  });

  it("asks a machine it couldn't reach again on a later report, once a while has passed", async () => {
    const { board, clock, machine, net, runner, project, projects, link } = await setup();
    await projects.set(machine.id, project.id, "~/Projects/app");

    net.up = false;
    board.services.projects.delete(project.id);
    // The first try fails on the way.
    await new Promise((resolve) => setImmediate(resolve));
    await link(true);
    await board.integrations.fleet.refresh(machine.id);
    // Too soon: the machine was asked a moment ago.
    expect(rootedAt(runner)).toHaveLength(1);

    clock.now = new Date(clock.now.getTime() + 11 * 60_000);
    await board.integrations.fleet.refresh(machine.id);
    await vi.waitFor(() => expect(rootedAt(runner)).toEqual([]), SERVER_WAIT);
    expect(runner.services.workingCopies.checkouts()).toEqual([]);
  });

  it("keeps the machine's project without its folder while a task is still in it", async () => {
    const { machine, runner, project, projects } = await setup();
    await projects.set(machine.id, project.id, "~/Projects/app");
    const [there] = rootedAt(runner);
    // A task an agent made there, from before the machine kept no copies (ADR 0042).
    const task = runner.services.tasks.create({ projectId: there!.id, title: "Made there" });

    expect(await projects.forget(machine.id, project.id)).toBeNull();
    expect(runner.services.projects.get(there!.id).workspaceRoot).toBeNull();
    expect(runner.services.tasks.summary(task.id).projectId).toBe(there!.id);
    expect(runner.services.workingCopies.checkouts()).toEqual([]);
  });

  it("forgets nothing when the board can't read its projects, only when it doesn't have one", async () => {
    const { board, machine, runner, project, projects } = await setup();
    await projects.set(machine.id, project.id, "~/Projects/app");
    vi.spyOn(board.services.projects, "get").mockImplementation(() => {
      throw new Error("database is closed");
    });

    await board.integrations.fleet.refresh(machine.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(rootedAt(runner)).toHaveLength(1);
    expect(runner.services.workingCopies.checkouts()).toMatchObject([{ boardId: project.id }]);
  });
});
