import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLONE_PROJECT_OPERATION } from "@repo/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { testEnv } from "../../test/gitEnv.ts";
import { AppError } from "../../errors.ts";
import { defineOperation, type MachineOperation } from "./operations.ts";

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
    remotes: { "/work/app": "git@github.com:acme/app.git" },
    autoSetUp: false,
    runner: { runnerHost: { home: () => home, operations: [clone] } },
    ...options,
  });
  stops.push(pair.stop);
  const { board } = pair;
  const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
  board.services.projects.create({ title: "Notes", workspaceRoot: "/work/notes" });
  const task = board.services.tasks.create({ projectId: project.id, title: "Ship it" });
  const projects = board.integrations.machineProjects;
  return { ...pair, project, task, projects };
}

describe("a project's folder on a machine", () => {
  it("is not set up until the user chooses one, and a task's hand-over uses the folder chosen", async () => {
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

    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    const there = runner.services.projects.get(runner.services.tasks.summary(task.id).projectId);
    expect(there.workspaceRoot).toBe(join(home, "Projects", "app"));
  });

  it("says the machine's own refusal for a folder it can't use, in the board's name for it", async () => {
    const { board, machine, project, projects } = await setup();
    board.integrations.machines.update(machine.id, { name: "devbox" });
    await expect(projects.set(machine.id, project.id, "~/nowhere")).rejects.toThrow(
      "There's no folder ~/nowhere on devbox",
    );
  });

  it("moves the project to another folder, never making a second one, and refuses while it holds a task of it", async () => {
    const { board, runner, machine, project, task, projects } = await setup();
    await projects.set(machine.id, project.id, "~/Projects/app");
    const first = runner.services.workingCopies.projectFor({
      id: project.id,
      title: "",
      remote: null,
      remoteUrl: null,
    })!;

    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    await expect(projects.set(machine.id, project.id, "~/Projects/app-next")).rejects.toThrow(
      "engine holds a task of App; take it back before choosing another folder",
    );

    await board.integrations.machineSync.release(task.id, {}, "user");
    await projects.set(machine.id, project.id, "~/Projects/app-next");
    const moved = runner.services.workingCopies.projectFor({
      id: project.id,
      title: "",
      remote: null,
      remoteUrl: null,
    })!;
    expect(moved.id).toBe(first.id);
    expect(moved.workspaceRoot).toBe(join(home, "Projects", "app-next"));
    expect(runner.services.projects.list().filter((p) => p.title === "App")).toHaveLength(1);
  });

  it("reports a chosen folder that is gone as missing", async () => {
    const { board, machine, project, projects } = await setup();
    const gone = repo(join(home, "Projects", "gone"), "https://github.com/acme/app.git");
    await projects.set(machine.id, project.id, "~/Projects/gone");
    rmSync(gone, { recursive: true, force: true });
    await board.integrations.machines.refresh(machine.id);
    expect((await projects.view(machine.id)).projects[0]).toMatchObject({ state: "missing", path: "~/Projects/gone" });
  });

  it("clones into the folder the user names over the URL they chose, then sets it up", async () => {
    const { board, machine, project, projects } = await setup();
    const view = await projects.view(machine.id);
    expect(view.projects[0]?.cloneUrls.map((u) => u.url)).toEqual([
      "git@github.com:acme/app.git",
      "https://github.com/acme/app.git",
    ]);
    board.events.length = 0;
    projects.clone(machine.id, project.id, { path: "~/fresh/app", url: "git@github.com:acme/app.git" });
    await vi.waitFor(async () =>
      expect((await projects.view(machine.id)).projects[0]).toMatchObject({
        state: "ready",
        path: "~/fresh/app",
        clone: null,
      }),
    );
    expect(board.events.some((e) => e.type === "machines.changed")).toBe(true);
  });

  it("keeps a clone that worked as finishing while the machine's report can't be read, until it reads ready", async () => {
    const { board, machine, project, projects } = await setup();
    // The status read after the clone fails (it never throws): the report from before stays.
    const refresh = vi.spyOn(board.integrations.machines, "refresh").mockResolvedValue();
    projects.clone(machine.id, project.id, { path: "~/finishing/app", url: "git@github.com:acme/app.git" });
    await vi.waitFor(async () =>
      expect((await projects.view(machine.id)).projects[0]).toMatchObject({
        state: "not-set-up",
        clone: { state: "running", progress: "Finishing…" },
      }),
    );
    // Not a clone still going: another can be started, and dismissing it just forgets it.
    projects.dismissClone(machine.id, project.id);
    expect((await projects.view(machine.id)).projects[0]?.clone).toBeNull();
    refresh.mockRestore();
    await board.integrations.machines.refresh(machine.id);
    expect((await projects.view(machine.id)).projects[0]).toMatchObject({ state: "ready", path: "~/finishing/app" });
  });

  it("is blocked on a runner too old to set projects up, which isn't sent a hand-over either", async () => {
    const { board, machine, project, task, projects, net } = await setup();
    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const body = (await res.json()) as { capabilities: string[] };
      return Response.json({ ...body, capabilities: body.capabilities.filter((c) => c !== "checkouts") });
    };
    await board.integrations.machines.check(machine.id);
    const view = await projects.view(machine.id);
    expect(view.blocked).toBe(
      "engine runs a version that clones projects by itself; update it to choose each project's folder there",
    );
    expect(view.projects[0]?.state).toBe("unknown");
    await expect(projects.set(machine.id, project.id, "~/Projects/app")).rejects.toThrow("update it to choose");
    await expect(board.integrations.machineSync.handOver(task.id, machine.id, "user")).rejects.toThrow(
      "update it first",
    );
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
    const { board, machine, project, projects } = await setup({
      remotes: { "/work/app": "git@github.com:acme/app.git", "/work/fork": "git@github.com:acme/app.git" },
    });
    const fork = board.services.projects.create({ title: "Fork", workspaceRoot: "/work/fork" });
    await projects.set(machine.id, fork.id, "~/Projects/app");
    await expect(projects.set(machine.id, project.id, "~/Projects/app")).rejects.toThrow(
      "That folder is already the checkout of another project on engine",
    );
  });

  it("asks a machine it hasn't heard from since starting before handing it a task", async () => {
    const { board, machine, project, task, projects } = await setup();
    await projects.set(machine.id, project.id, "~/Projects/app");
    board.integrations.machines.stop();
    board.integrations.machines.start();
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    expect(board.services.tasks.summary(task.id).hold).toMatchObject({ machineId: machine.id });
  });

  it("shows a clone that failed with the machine's sentence until it is dismissed", async () => {
    const failing = defineOperation({
      spec: CLONE_PROJECT_OPERATION,
      run: () =>
        Promise.reject(new AppError("CONFLICT", "Couldn't clone git@github.com:acme/app.git: Permission denied")),
    });
    const { machine, project, projects } = await setup({}, failing);
    projects.clone(machine.id, project.id, { path: "~/denied/app", url: "git@github.com:acme/app.git" });
    await vi.waitFor(async () =>
      expect((await projects.view(machine.id)).projects[0]?.clone).toMatchObject({
        state: "failed",
        error: "Couldn't clone git@github.com:acme/app.git: Permission denied",
      }),
    );
    projects.dismissClone(machine.id, project.id);
    expect((await projects.view(machine.id)).projects[0]?.clone).toBeNull();
  });

  it("cancels a clone still going on the machine, and refuses a second one meanwhile", async () => {
    const stopped = { value: false };
    const slow = defineOperation({
      spec: CLONE_PROJECT_OPERATION,
      run: ({ signal, update }) =>
        new Promise((_resolve, reject) => {
          update({ progress: "Receiving objects:  10% (1/10)" });
          signal.addEventListener("abort", () => {
            stopped.value = true;
            reject(new Error("aborted"));
          });
        }),
    });
    const { machine, project, projects } = await setup({}, slow);
    projects.clone(machine.id, project.id, { path: "~/slow/app", url: "git@github.com:acme/app.git" });
    await vi.waitFor(async () =>
      expect((await projects.view(machine.id)).projects[0]?.clone).toMatchObject({
        state: "running",
        progress: "Receiving objects:  10% (1/10)",
      }),
    );
    expect(() =>
      projects.clone(machine.id, project.id, { path: "~/slow/again", url: "git@github.com:acme/app.git" }),
    ).toThrow("That project is being cloned there already");
    projects.dismissClone(machine.id, project.id);
    await vi.waitFor(() => expect(stopped.value).toBe(true));
    await vi.waitFor(async () => expect((await projects.view(machine.id)).projects[0]?.clone).toBeNull());
  });

  it("keeps two of the board's projects of one repository apart, each with its own folder", async () => {
    const { board, runner, machine, project, task, projects } = await setup({
      remotes: { "/work/app": "git@github.com:acme/app.git", "/work/fork": "git@github.com:acme/app.git" },
    });
    const fork = board.services.projects.create({ title: "Fork", workspaceRoot: "/work/fork" });
    await projects.set(machine.id, fork.id, "~/Projects/app");
    // App, never set up there, is not the fork's: its task isn't handed into the fork's folder.
    await expect(board.integrations.machineSync.handOver(task.id, machine.id, "user")).rejects.toThrow(
      "App isn't set up on engine",
    );

    await projects.set(machine.id, project.id, "~/Projects/app-next");
    const view = await projects.view(machine.id);
    expect(view.projects.find((p) => p.projectId === fork.id)).toMatchObject({ path: "~/Projects/app" });
    expect(view.projects.find((p) => p.projectId === project.id)).toMatchObject({ path: "~/Projects/app-next" });
    expect(
      runner.services.workingCopies.checkoutOf({
        id: fork.id,
        title: "Fork",
        remote: "github.com/acme/app",
        remoteUrl: null,
      }),
    ).toBe(join(home, "Projects", "app"));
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

// Run on checks the machine first (docs/features/remote-machines.md#choosing-the-machine): a machine known not to
// have the project's folder can't be chosen until it is set up there; one that can't say can.
describe("choosing a machine for a project's tasks", () => {
  const remoteOf = (root: string) =>
    root === "/work/app" ? { remote: "github.com/acme/app", remoteUrl: "git@github.com:acme/app.git" } : null;
  const choose = () => setup({ board: { readRemote: remoteOf } });

  it("refuses a machine the project isn't set up on, for a task and for the project, until it is", async () => {
    const { board, machine, project, task, projects } = await choose();
    const s = board.services;
    expect(() => s.tasks.setRunOn(task.id, machine.id, "user")).toThrow("App isn't set up on engine: set it up first");
    expect(() => s.projects.update(project.id, { runOn: machine.id })).toThrow(
      "App isn't set up on engine: set it up first",
    );
    expect(s.tasks.summary(task.id).runOn).toBeNull();

    await projects.set(machine.id, project.id, "~/Projects/app");
    expect(s.tasks.setRunOn(task.id, machine.id, "user").runOn).toBe(machine.id);
    expect(s.projects.update(project.id, { runOn: machine.id }).runOn).toBe(machine.id);
  });

  it("refuses a machine whose chosen folder is gone, but not a re-save of the choice already made", async () => {
    const { board, machine, project, task, projects } = await choose();
    const s = board.services;
    const gone = repo(join(home, "Projects", "gone-again"), "https://github.com/acme/app.git");
    await projects.set(machine.id, project.id, "~/Projects/gone-again");
    s.tasks.setRunOn(task.id, machine.id, "user");
    s.projects.update(project.id, { runOn: machine.id });
    rmSync(gone, { recursive: true, force: true });
    await board.integrations.machines.refresh(machine.id);

    const other = s.tasks.create({ projectId: project.id, title: "Another" });
    expect(() => s.tasks.setRunOn(other.id, machine.id, "user")).toThrow(
      "App's folder on engine isn't there any more: set it up again first",
    );
    // What was chosen stays chosen; the hand-over says what's wrong when it comes to it.
    expect(s.tasks.setRunOn(task.id, machine.id, "user").runOn).toBe(machine.id);
    expect(s.projects.update(project.id, { runOn: machine.id, title: "App" }).runOn).toBe(machine.id);
  });

  it("allows a machine that can't say, and any machine for a project with no repository", async () => {
    const { board, machine, task, net } = await choose();
    const s = board.services;
    const notes = s.projects.list().find((p) => p.title === "Notes")!;
    const note = s.tasks.create({ projectId: notes.id, title: "Write it" });
    expect(s.tasks.setRunOn(note.id, machine.id, "user").runOn).toBe(machine.id);

    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const body = (await res.json()) as { capabilities: string[] };
      return Response.json({ ...body, capabilities: body.capabilities.filter((c) => c !== "checkouts") });
    };
    await board.integrations.machines.check(machine.id);
    expect(s.tasks.setRunOn(task.id, machine.id, "user").runOn).toBe(machine.id);
  });
});
