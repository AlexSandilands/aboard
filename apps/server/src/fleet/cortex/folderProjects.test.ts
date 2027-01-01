import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, type AddedProject } from "@repo/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { testEnv } from "../../test/gitEnv.ts";
import { createTestHarness } from "../../test/harness.ts";
import { asOwner, signInBrowser } from "../../test/signIn.ts";
import { createFolderProjects } from "./folderProjects.ts";

// A folder on a machine and its repository, end to end (docs/features/cortex.md#adding-a-folder, ADR 0049): what adding
// one makes, and a folder project keyed by the repository its folder has gained. Real git, on a machine of its own.

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args],
    { cwd, env: testEnv(), stdio: "ignore" },
  );

let home: string;
const at = (...parts: string[]) => join(home, ...parts);
function repo(name: string, url: string | null): string {
  const dir = at(name);
  mkdirSync(join(dir, "docs"), { recursive: true });
  git(dir, "init", "--quiet");
  if (url) git(dir, "remote", "add", "origin", url);
  writeFileSync(join(dir, "docs", "README.md"), "hi\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "first");
  return dir;
}

beforeAll(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), `${BRAND.id}-folder-projects-`)));
  repo("app", "git@github.com:Acme/App.git");
  repo("app-next", "https://github.com/acme/app.git");
  repo("over-443", "ssh://git@ssh.github.com:443/acme/tunnel.git");
  repo("lab", "https://gitlab.example.com/group/sub/lab.git");
  repo("work", "git@github.com-work:acme/work.git");
  repo("team", "git@github-team:acme/team.git");
  repo("short", "github-short:acme/short.git");
  // As somebody may write it by hand, which git reads without the quotes.
  appendFileSync(
    join(repo("quoted", null), ".git", "config"),
    '[remote "origin"]\n\turl = "https://github.com/acme/quoted.git"\n',
  );
  repo("local", null);
  repo("path-origin", "/srv/git/app.git");
  // To git a folder beside the checkout, though it reads like an address.
  repo("relative-origin", "mirror.example/team/app.git");
  git(at("app"), "worktree", "add", "--quiet", at("app-worktree"));
  mkdirSync(at("notes"));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

async function setup(options: Parameters<typeof createBoardAndRunner>[0] = {}) {
  const pair = await createBoardAndRunner({
    autoSetUp: false,
    runner: { runnerHost: { home: () => home } },
    ...options,
  });
  stops.push(pair.stop);
  const { board, machine } = pair;
  const { folderProjects, machineProjects } = board.integrations;
  const add = (folder: string) => folderProjects.add({ machineId: machine.id, folder }, {});
  /** The project's folder on the machine, as the machine reports it. */
  const checkout = (projectId: string) =>
    board.integrations.fleet.checkouts(machine.id)?.find((c) => c.projectId === projectId) ?? null;
  const projects = () => board.services.projects.list({ includeArchived: true });
  return { ...pair, folderProjects, machineProjects, add, checkout, projects };
}

describe("adding a folder", () => {
  it("makes one project of a repository, whichever of its clones is added and though it was archived", async () => {
    const { board, machine, add, checkout, projects } = await setup();
    const app = await add(at("app"));
    expect(app).toMatchObject({ repository: "github.com/acme/app", onMachine: null, runOn: machine.id });
    expect(app.outcome).toBe("added");
    expect(checkout(app.id)).toMatchObject({ state: "ready", path: "~/app" });
    // A second clone: the first stays the project's folder, and the user is told so.
    expect(await add(at("app-next"))).toMatchObject({
      id: app.id,
      outcome: "existing",
      note: `Its folder on ${machine.name} is still ~/app`,
    });
    board.services.projects.update(app.id, { archived: true });
    expect(await add(at("app"))).toMatchObject({ id: app.id, archivedAt: null, outcome: "restored" });
    expect(checkout(app.id)).toMatchObject({ state: "ready", path: "~/app" });
    expect(projects()).toHaveLength(1);

    // What isn't the top of a main checkout of a repository with an address is a project of the folder itself.
    for (const folder of [at("app", "docs"), at("app-worktree"), at("relative-origin")]) {
      expect(await add(folder)).toMatchObject({
        repository: null,
        onMachine: { machineId: machine.id, folder, remote: null },
        outcome: "added",
      });
    }
  });

  it("answers over REST, to the owner's browser alone", async () => {
    const { board, machine } = await setup();
    const body = JSON.stringify({ onMachine: { machineId: machine.id, folder: at("app") } });
    const init = { method: "POST", headers: { "content-type": "application/json" }, body };
    expect((await board.request("/api/projects", init)).status).toBe(403);
    const owner = await signInBrowser(board);
    const first = await owner.request("/api/projects", init);
    expect(first.status).toBe(201);
    const added = (await first.json()) as AddedProject;
    expect(added).toMatchObject({ repository: "github.com/acme/app", outcome: "added" });
    const again = await owner.request("/api/projects", init);
    expect(again.status).toBe(200);
    expect((await again.json()) as AddedProject).toMatchObject({ id: added.id, outcome: "existing" });
    // Two keys at once are refused, rather than one of them dropped.
    const both = { onMachine: { machineId: machine.id, folder: at("lab") }, repository: "github.com/acme/lab" };
    const refused = await owner.request("/api/projects", { ...init, body: JSON.stringify(both) });
    expect(refused.status).toBe(400);
    expect(board.services.projects.list()).toHaveLength(1);
  });
});

describe("a folder project whose folder has gained a repository", () => {
  /** A folder project whose folder is a checkout by now. `takeUp`: its machine makes its own project, as a run does. */
  async function noticed(folder = at("app"), options: Parameters<typeof createBoardAndRunner>[0] = {}) {
    const pair = await setup(options);
    const { board, runner, machine } = pair;
    const project = board.services.projects.create({ title: "App", onMachine: { machineId: machine.id, folder } });
    const copy = { id: project.id, title: project.title, remote: null, remoteUrl: null, folder };
    const takeUp = async () => (await runner.services.workingCopies.folderProject(copy)).id;
    await board.integrations.fleet.check(machine.id);
    const now = () => board.services.projects.get(project.id);
    return { ...pair, project, now, takeUp };
  }

  it("is keyed by it as the same project, at the same folder", async () => {
    const { board, runner, machine, project, now, takeUp, folderProjects, checkout } = await noticed();
    expect(now().onMachine?.remote).toBe("github.com/acme/app");
    const there = await takeUp();

    await folderProjects.keyNoticed();
    expect(now()).toMatchObject({
      title: "App",
      repository: "github.com/acme/app",
      onMachine: null,
      runOn: machine.id,
    });
    expect(checkout(project.id)).toMatchObject({ state: "ready", path: "~/app" });
    expect(board.services.projectFolders.get(machine.id, project.id)).toMatchObject({ path: "~/app" });
    expect(runner.services.workingCopies.boardProjects()).toMatchObject([
      { boardId: project.id, project: { id: there, workspaceRoot: at("app") }, checkout: at("app") },
    ]);
  });

  it("stays the folder's while it is busy, away, moved, archived or another project has the repository", async () => {
    const { board, runner, project, now, takeUp, link, folderProjects, clock } = await noticed();
    const { projects, sail } = board.services;
    const there = await takeUp();
    const keyed = async () => {
      clock.now = new Date(clock.now.getTime() + 11 * 60_000);
      await folderProjects.keyNoticed();
      return now().repository !== null;
    };
    const busy = (on: typeof sail, projectId: string) => {
      const candidate = { dedupeKey: "busy", summary: "review", projectId };
      const run = on.start(on.record({ automation: "review_prs", candidate, dryRun: false })!.id);
      return () => on.finish(run.id, { status: "succeeded" });
    };
    // A thread linked a moment ago is at work until the board has read it.
    clock.now = new Date();
    const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it" }));
    board.services.links.add(task.id, { t3Thread: { environmentId: "env", threadId: "thread" } }, "claude");
    await folderProjects.keyNoticed();
    expect([now().repository, "an agent"]).toEqual([null, "an agent"]);

    const other = projects.create({ title: "Other", repository: "github.com/acme/app" });
    projects.update(other.id, { archived: true });
    expect([await keyed(), "another project has it"]).toEqual([false, "another project has it"]);
    asOwner(() => projects.delete(other.id));

    const endHere = busy(sail, project.id);
    expect([await keyed(), "a run of the board's"]).toEqual([false, "a run of the board's"]);
    endHere();
    const endThere = busy(runner.services.sail, there);
    expect([await keyed(), "a run on the machine"]).toEqual([false, "a run on the machine"]);
    // Nor when the owner asks for it.
    const owner = await signInBrowser(board);
    const give = { method: "PATCH", json: { repository: "github.com/acme/app" } };
    expect((await owner.request(`/api/projects/${project.id}`, give)).status).toBe(409);
    expect(now()).toMatchObject({ repository: null, onMachine: { folder: at("app") } });
    endThere();

    await link(false);
    expect([await keyed(), "its machine is away"]).toEqual([false, "its machine is away"]);
    await link(true);
    projects.lockForMove(project.id, "moving");
    expect([await keyed(), "moving"]).toEqual([false, "moving"]);
    projects.lockForMove(project.id, null);
    projects.update(project.id, { archived: true });
    expect([await keyed(), "archived"]).toEqual([false, "archived"]);
    projects.update(project.id, { archived: false });
    expect(await keyed()).toBe(true);
  });
});

describe("a folder on a Windows machine", () => {
  const FOLDER = "C:\\Users\\me\\app";
  /** A board with a Windows machine that says `C:\Users\me\app` is a checkout, and what it was asked to record. */
  function windows(elsewhere: (address: string) => boolean = () => false) {
    const board = createTestHarness();
    const machine = board.services.fleet.add({
      instanceId: randomUUID(),
      name: "pc",
      routes: [{ kind: "socket", deviceId: "pc" }],
    });
    board.services.fleet.observe(machine.id, { version: "1.0.0", protocolVersion: 1, platform: "win32-x64" });
    const recorded: Array<{ projectId: string; path: string }> = [];
    const check = { ok: true, path: "~/app", branch: "main", error: null };
    const folderProjects = createFolderProjects({
      services: () => board.services,
      fleet: { isConnected: (id) => id === machine.id },
      projects: {
        browse: async (_id, path) => ({
          path: path!,
          parentPath: null,
          entries: [],
          repository: path!.toLowerCase() === FOLDER.toLowerCase() ? "github.com/acme/app" : null,
        }),
        state: () => "not-set-up",
        set: async (_id, projectId, path) => {
          recorded.push({ projectId, path });
          return check;
        },
        asCheckout: async (_id, project, _repository, path, { dryRun }) => {
          if (!dryRun) recorded.push({ projectId: project.id, path });
          return check;
        },
      },
      elsewhere,
      bus: board.bus,
      log: { warn: () => {} },
    });
    return { board, machine, folderProjects, recorded };
  }

  it("is added by its repository, and its own project found whatever the case and slashes", async () => {
    const { board, machine, folderProjects, recorded } = windows();
    const added = await folderProjects.add({ machineId: machine.id, folder: FOLDER }, {});
    expect(added).toMatchObject({ title: "app", repository: "github.com/acme/app", runOn: machine.id, note: null });
    expect(recorded).toEqual([{ projectId: added.id, path: FOLDER }]);

    const second = windows();
    const own = second.board.services.projects.create({
      onMachine: { machineId: second.machine.id, folder: "c:/users/me/app/" },
    });
    second.board.services.projects.update(own.id, { archived: true });
    expect(await second.folderProjects.add({ machineId: second.machine.id, folder: FOLDER }, {})).toMatchObject({
      id: own.id,
      outcome: "restored",
    });
    await second.folderProjects.keyNoticed();
    expect(second.board.services.projects.get(own.id).repository).toBe("github.com/acme/app");
    expect(board.services.projects.list()).toHaveLength(1);
  });

  it("is keyed by itself once its remote is noticed, a moment later, and not after a stop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const { board, machine, folderProjects } = windows();
      const { projects } = board.services;
      const project = projects.create({ onMachine: { machineId: machine.id, folder: FOLDER } });
      const other = projects.create({ onMachine: { machineId: machine.id, folder: "C:\\other" } });
      folderProjects.start();
      projects.noticeRemote(machine.id, FOLDER, "https://github.com/acme/app.git");
      expect(projects.get(project.id).repository).toBeNull();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(projects.get(project.id).repository).toBe("github.com/acme/app");
      folderProjects.stop();
      projects.noticeRemote(machine.id, "C:\\other", "https://github.com/acme/other.git");
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(projects.get(other.id).repository).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays the folder's while another board of the server has the repository", async () => {
    const asked: string[] = [];
    let there = true;
    const { board, machine, folderProjects, recorded } = windows((address) => {
      asked.push(address);
      return there;
    });
    const project = board.services.projects.create({ onMachine: { machineId: machine.id, folder: FOLDER } });
    board.services.projects.noticeRemote(machine.id, FOLDER, "https://github.com/acme/app.git");
    await folderProjects.keyNoticed();
    expect(asked).toEqual(["github.com/acme/app"]);
    expect(recorded).toEqual([]);
    expect(board.services.projects.get(project.id)).toMatchObject({
      repository: null,
      onMachine: { remote: "github.com/acme/app" },
    });
    // Gone from the other board, it is this one's.
    there = false;
    await folderProjects.keyNoticed();
    expect(board.services.projects.get(project.id).repository).toBe("github.com/acme/app");
  });

  it("is keyed on one board alone when two notice the same repository at once", async () => {
    const boards: Array<ReturnType<typeof windows>> = [];
    const has = (board: ReturnType<typeof windows>, address: string) =>
      board.board.services.projects.list().some((p) => p.repository === address);
    const first = windows((address) => has(boards[1]!, address));
    const second = windows((address) => has(boards[0]!, address));
    boards.push(first, second);
    for (const { board, machine } of boards) {
      board.services.projects.create({ onMachine: { machineId: machine.id, folder: FOLDER } });
      board.services.projects.noticeRemote(machine.id, FOLDER, "https://github.com/acme/app.git");
    }
    await Promise.all(boards.map((b) => b.folderProjects.keyNoticed()));
    // Both asked their machine before either was keyed.
    expect(boards.map((b) => b.recorded.length)).toEqual([1, 1]);
    expect(boards.filter((b) => has(b, "github.com/acme/app"))).toHaveLength(1);
  });
});
