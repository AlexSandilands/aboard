import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, repositoryUrl, type AddedProject, type UpdatedProject } from "@repo/contracts";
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

/** What an older runner answers a picker: the same listing with nothing said of the repository. */
const withoutRepository = async (path: string, res: Response): Promise<Response> => {
  if (!path.startsWith("/fleet/jobs/")) return res;
  const text = await res.text();
  return new Response(text.replaceAll(/,"repository":(?:null|"[^"]*")/g, ""), {
    status: res.status,
    headers: res.headers,
  });
};

describe("a machine's folder, to a picker", () => {
  it("says the repository of the top of a main checkout, and of nothing else", async () => {
    const { machineProjects, machine } = await setup();
    const repositoryOf = async (folder: string) => (await machineProjects.browse(machine.id, folder)).repository;
    expect(await repositoryOf(at("app"))).toBe("github.com/acme/app");
    expect(await repositoryOf(at("app") + "/")).toBe("github.com/acme/app");
    expect(await repositoryOf(at("lab"))).toBe("gitlab.example.com/group/sub/lab");
    expect(await repositoryOf(at("over-443"))).toBe("github.com/acme/tunnel");
    expect(await repositoryOf(at("quoted"))).toBe("github.com/acme/quoted");
    expect(await repositoryOf(at("short"))).toBe("github-short/acme/short");
    const paths = [at("path-origin"), at("relative-origin")];
    const others = [at("app", "docs"), at("app-worktree"), at("local"), ...paths, at("notes"), home];
    expect(await Promise.all(others.map(repositoryOf))).toEqual(others.map(() => null));
  });
});

describe("adding a folder", () => {
  it("makes the project of its repository, with the folder as the machine's checkout and where its tasks run", async () => {
    const { board, machine, add, checkout, projects } = await setup();
    const added = await add(at("app"));
    expect(added).toMatchObject({
      title: "app",
      repository: "github.com/acme/app",
      onMachine: null,
      runOn: machine.id,
      outcome: "added",
      note: null,
    });
    expect(checkout(added.id)).toMatchObject({ state: "ready", path: "~/app" });
    expect(board.services.projectFolders.get(machine.id, added.id)).toMatchObject({
      path: "~/app",
      remote: "github.com/acme/app",
    });
    expect(projects()).toHaveLength(1);
  });

  it("takes any host's repository, and GitHub's over its other SSH address", async () => {
    const { add, checkout } = await setup();
    const lab = await add(at("lab"));
    expect(lab).toMatchObject({ repository: "gitlab.example.com/group/sub/lab", onMachine: null, note: null });
    const tunnel = await add(at("over-443"));
    expect(tunnel).toMatchObject({ repository: "github.com/acme/tunnel", onMachine: null, note: null });
    expect(checkout(tunnel.id)).toMatchObject({ state: "ready", path: "~/over-443" });
  });

  it("makes a project of the folder itself for a subfolder, a worktree and a folder with no origin", async () => {
    const { machine, add } = await setup();
    const paths = [at("path-origin"), at("relative-origin")];
    for (const folder of [at("app", "docs"), at("app-worktree"), at("local"), at("notes"), ...paths]) {
      expect(await add(folder)).toMatchObject({
        repository: null,
        onMachine: { machineId: machine.id, folder, remote: null },
        runOn: machine.id,
        outcome: "added",
      });
    }
  });

  it.each([
    ["work", "github.com-work/acme/work"],
    ["team", "github-team/acme/team"],
    ["short", "github-short/acme/short"],
  ])("makes a project of the folder when its host may be an SSH alias (%s)", async (name, repository) => {
    const { board, machine, add, folderProjects, checkout } = await setup();
    const own = await add(at(name));
    expect(own).toMatchObject({
      repository: null,
      onMachine: { machineId: machine.id, folder: at(name), remote: repository },
      runOn: machine.id,
      outcome: "added",
      note: null,
    });
    // Nor is it keyed by it later, until the owner says it is an address others can use.
    await folderProjects.keyNoticed();
    expect(board.services.projects.get(own.id).repository).toBeNull();
    expect(await folderProjects.update(own.id, { repository: repositoryUrl(repository) })).toMatchObject({
      repository,
      note: null,
    });
    expect(checkout(own.id)).toMatchObject({ state: "ready", path: `~/${name}` });
    // The board has a project of that address by now, so the folder opens it.
    expect(await add(at(name))).toMatchObject({ id: own.id, outcome: "existing", note: null });
  });

  it("makes a project of the folder on a machine too old to say its repository, as it did before", async () => {
    const { machine, net, add } = await setup();
    net.rewrite = withoutRepository;
    expect(await add(at("app"))).toMatchObject({
      repository: null,
      onMachine: { machineId: machine.id, folder: at("app") },
      outcome: "added",
    });
  });

  it("makes a project of a folder its machine won't take as a checkout", async () => {
    const { runner, machine, add } = await setup();
    // The runner's own folder of clones is never a project's checkout (projectFolders.ts).
    const { forbidden } = runner.integrations.runnerHost.folders;
    (forbidden as string[]).push(at("app"));
    try {
      expect(await add(at("app"))).toMatchObject({
        repository: null,
        onMachine: { machineId: machine.id, folder: at("app") },
      });
    } finally {
      (forbidden as string[]).pop();
    }
  });

  it("opens the repository's project already on the board, setting the folder only where it has none", async () => {
    const { board, machine, add, checkout, projects } = await setup();
    const app = board.services.projects.create({ title: "The app", repository: "github.com/acme/app" });
    expect(await add(at("app"))).toMatchObject({ id: app.id, title: "The app", outcome: "existing", note: null });
    expect(checkout(app.id)).toMatchObject({ state: "ready", path: "~/app" });
    // The only machine is where every project runs, whoever sets its folder.
    expect(board.services.projects.get(app.id).runOn).toBe(machine.id);

    // A second clone: the first stays the project's folder, and the user is told so.
    expect(await add(at("app-next"))).toMatchObject({
      id: app.id,
      outcome: "existing",
      note: `Its folder on ${machine.name} is still ~/app`,
    });
    expect(checkout(app.id)).toMatchObject({ path: "~/app" });
    // The same folder again has nothing to tell.
    expect(await add(at("app"))).toMatchObject({ id: app.id, outcome: "existing", note: null });
    expect(projects()).toHaveLength(1);
  });

  it("brings an archived project of the repository back, with the folder", async () => {
    const { board, add, checkout, projects } = await setup();
    const app = board.services.projects.create({ repository: "github.com/acme/app" });
    board.services.projects.update(app.id, { archived: true });
    expect(await add(at("app"))).toMatchObject({ id: app.id, archivedAt: null, outcome: "restored", note: null });
    expect(checkout(app.id)).toMatchObject({ state: "ready", path: "~/app" });
    expect(projects()).toHaveLength(1);
  });

  it("goes to the folder's own project when it has one, which is keyed by the repository after", async () => {
    const { board, machine, add, folderProjects } = await setup();
    const own = board.services.projects.create({ onMachine: { machineId: machine.id, folder: at("app") } });
    await expect(add(at("app"))).rejects.toMatchObject({ code: "CONFLICT" });
    board.services.projects.update(own.id, { archived: true });
    expect(await add(at("app"))).toMatchObject({ id: own.id, outcome: "restored" });
    await folderProjects.keyNoticed();
    expect(board.services.projects.get(own.id)).toMatchObject({ repository: "github.com/acme/app", onMachine: null });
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

  it("is noticed from the machine's status, with no call that names the folder, and keyed by it", async () => {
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
    // The machine's own project for it stays the same one, at the same folder.
    expect(runner.services.workingCopies.boardProjects()).toMatchObject([
      { boardId: project.id, project: { id: there, workspaceRoot: at("app") }, checkout: at("app") },
    ]);
  });

  it("is noticed and keyed by an origin written in quotes", async () => {
    const { project, now, folderProjects, checkout } = await noticed(at("quoted"));
    expect(now().onMachine?.remote).toBe("github.com/acme/quoted");
    await folderProjects.keyNoticed();
    expect(now()).toMatchObject({ repository: "github.com/acme/quoted", onMachine: null });
    expect(checkout(project.id)).toMatchObject({ state: "ready", path: "~/quoted" });
  });

  it("waits for a real address while its origin may use an SSH alias, and is keyed once the origin has one", async () => {
    const folder = repo("aliased", "git@github-work:acme/aliased.git");
    const { board, machine, project, now, folderProjects, checkout } = await noticed(folder);
    expect(now().onMachine?.remote).toBe("github-work/acme/aliased");
    await folderProjects.keyNoticed();
    expect(now().repository).toBeNull();
    git(folder, "remote", "set-url", "origin", "git@github.com:acme/aliased.git");
    await board.integrations.fleet.check(machine.id);
    await folderProjects.keyNoticed();
    expect(now()).toMatchObject({ repository: "github.com/acme/aliased", onMachine: null });
    expect(checkout(project.id)).toMatchObject({ state: "ready", path: "~/aliased" });
  });

  it.each([
    ["had no origin", null],
    ["may use an SSH alias", "git@github-work:acme/fresh.git"],
  ])(
    "is noticed on a machine that never ran anything for it, once an origin that %s names a repository",
    async (what, url) => {
      const folder = repo(url ? "fresh-aliased" : "fresh", url);
      const { board, runner, machine, folderProjects, checkout } = await setup();
      const owner = await signInBrowser(board);
      const res = await owner.request("/api/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ onMachine: { machineId: machine.id, folder } }),
      });
      const { id } = (await res.json()) as AddedProject;
      expect(board.services.projects.get(id)).toMatchObject({ repository: null, onMachine: { folder } });
      expect(runner.services.workingCopies.boardProjects()).toEqual([]);

      git(folder, "remote", url ? "set-url" : "add", "origin", "git@github.com:acme/fresh.git");
      await board.integrations.fleet.check(machine.id);
      await folderProjects.keyNoticed();
      expect(board.services.projects.get(id)).toMatchObject({ repository: "github.com/acme/fresh", onMachine: null });
      expect(checkout(id)).toMatchObject({ state: "ready" });
    },
  );

  it.each([
    ["is removed", (folder: string) => git(folder, "remote", "remove", "origin")],
    ["becomes a path on disk", (folder: string) => git(folder, "remote", "set-url", "origin", "/srv/git/app.git")],
  ])("is no longer offered an address once its origin %s", async (what, change) => {
    const folder = repo(what.replaceAll(" ", "-"), "git@github-work:acme/lost.git");
    const { board, machine, project, now, checkout } = await noticed(folder);
    expect(now().onMachine?.remote).toBe("github-work/acme/lost");
    change(folder);
    await board.integrations.fleet.check(machine.id);
    expect(now()).toMatchObject({ repository: null, onMachine: { machineId: machine.id, folder, remote: null } });
    expect(checkout(project.id)).toBeNull();
    // And offered again if it comes back.
    git(folder, "config", "--replace-all", "remote.origin.url", "git@github-work:acme/lost.git");
    await board.integrations.fleet.check(machine.id);
    expect(now().onMachine?.remote).toBe("github-work/acme/lost");
  });

  it("keeps the address while its folder can't be looked at", async () => {
    const folder = repo("away", "git@github-work:acme/away.git");
    const { board, machine, now } = await noticed(folder);
    renameSync(folder, `${folder}-unmounted`);
    await board.integrations.fleet.check(machine.id);
    expect(now().onMachine?.remote).toBe("github-work/acme/away");
  });

  it("is noticed and keyed in a main checkout whose Git directory is elsewhere", async () => {
    const folder = at("separate");
    git(home, "init", "--quiet", `--separate-git-dir=${at("separate.git")}`, folder);
    git(folder, "remote", "add", "origin", "https://github.com/acme/separate.git");
    const { project, now, folderProjects, checkout } = await noticed(folder);
    expect(now().onMachine?.remote).toBe("github.com/acme/separate");
    await folderProjects.keyNoticed();
    expect(now()).toMatchObject({ repository: "github.com/acme/separate", onMachine: null });
    expect(checkout(project.id)).toMatchObject({ state: "ready", path: "~/separate" });
  });

  it("isn't noticed on a machine too old to be asked, which keeps its status", async () => {
    const { board, machine, net, project, now } = await noticed(at("lab"));
    board.services.projects.update(project.id, { onMachine: { machineId: machine.id, folder: at("app") } });
    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const descriptor = (await res.json()) as { capabilities: string[] };
      return Response.json({
        ...descriptor,
        capabilities: descriptor.capabilities.filter((capability) => capability !== "folderRemotes"),
      });
    };
    expect(await board.integrations.fleet.check(machine.id)).toMatchObject({ connection: "connected" });
    expect(board.integrations.fleet.checkouts(machine.id)).not.toBeNull();
    expect(net.sent.filter((r) => r.path === "/fleet/folders/remotes")).toHaveLength(1);
    expect(now().onMachine).toMatchObject({ folder: at("app"), remote: null });
  });

  it("isn't noticed by an origin that is a relative path, though it reads like an address", async () => {
    const folder = at("relative-origin");
    const { board, machine, project, now, folderProjects } = await noticed(folder);
    expect(now().onMachine?.remote).toBeNull();
    // As a call from an agent in the folder gives it.
    board.services.projects.noticeRemote(machine.id, folder, "mirror.example/team/app.git");
    await folderProjects.keyNoticed();
    expect(now()).toMatchObject({ id: project.id, repository: null, onMachine: { folder, remote: null } });
  });

  it("isn't reported for a subfolder, and stays one when a call named the subfolder's remote", async () => {
    const folder = at("app", "docs");
    const { board, machine, project, now, folderProjects } = await noticed(folder);
    expect(now().onMachine?.remote).toBeNull();
    board.services.projects.noticeRemote(machine.id, folder, "https://github.com/acme/app");
    await folderProjects.keyNoticed();
    expect(now()).toMatchObject({ id: project.id, repository: null, onMachine: { folder } });
    expect(now().onMachine?.remote).toBe("github.com/acme/app");
  });

  it("waits while an agent or a run of Sail's works on the project", async () => {
    const { board, project, now, folderProjects, clock } = await noticed();
    const run = board.services.sail.record({
      automation: "review_prs",
      candidate: { dedupeKey: "busy", summary: "review", projectId: project.id },
      dryRun: false,
    })!;
    board.services.sail.start(run.id);
    await folderProjects.keyNoticed();
    expect(now().repository).toBeNull();
    board.services.sail.finish(run.id, { status: "succeeded" });

    // A thread linked a moment ago is at work until the board has read it.
    const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it" }));
    board.services.links.add(task.id, { t3Thread: { environmentId: "env", threadId: "thread" } }, "claude");
    clock.now = new Date();
    await folderProjects.keyNoticed();
    expect(now().repository).toBeNull();

    clock.now = new Date(Date.now() + 60 * 60_000);
    await folderProjects.keyNoticed();
    expect(now().repository).toBe("github.com/acme/app");
  });

  it("waits while its machine itself runs something for it, and asks again later", async () => {
    const { runner, now, takeUp, folderProjects, clock } = await noticed();
    const there = await takeUp();
    const run = runner.services.sail.record({
      automation: "review_prs",
      candidate: { dedupeKey: "there", summary: "review", projectId: there },
      dryRun: false,
    })!;
    runner.services.sail.start(run.id);
    await folderProjects.keyNoticed();
    expect(now().repository).toBeNull();
    runner.services.sail.finish(run.id, { status: "succeeded" });
    clock.now = new Date(clock.now.getTime() + 11 * 60_000);
    await folderProjects.keyNoticed();
    expect(now().repository).toBe("github.com/acme/app");
  });

  it("stays the folder's while another project here has the repository, an archived one too", async () => {
    const { board, now, folderProjects } = await noticed();
    const other = board.services.projects.create({ title: "Other", repository: "github.com/acme/app" });
    board.services.projects.update(other.id, { archived: true });
    await folderProjects.keyNoticed();
    expect(now()).toMatchObject({ repository: null, onMachine: { remote: "github.com/acme/app" } });
  });

  it("waits for its machine to be connected, and is left alone while it is moved or archived", async () => {
    const { board, link, project, now, folderProjects } = await noticed();
    await link(false);
    await folderProjects.keyNoticed();
    expect(now().repository).toBeNull();
    await link(true);

    board.services.projects.lockForMove(project.id, "moving");
    await folderProjects.keyNoticed();
    board.services.projects.lockForMove(project.id, null);
    expect(now().repository).toBeNull();
    board.services.projects.update(project.id, { archived: true });
    await folderProjects.keyNoticed();
    expect(now().repository).toBeNull();

    board.services.projects.update(project.id, { archived: false });
    await folderProjects.keyNoticed();
    expect(now().repository).toBe("github.com/acme/app");
  });

  it("has no checks proposed for it when it is keyed by itself, as when its folder is set up", async () => {
    const { board, add, machine, now, folderProjects } = await noticed();
    const checkoutSet = vi.spyOn(board.integrations.projectChecks, "checkoutSet");
    await folderProjects.keyNoticed();
    expect(now().repository).toBe("github.com/acme/app");
    expect(checkoutSet).not.toHaveBeenCalled();
    const lab = await add(at("lab"));
    expect(checkoutSet.mock.calls).toEqual([[machine.id, lab.id]]);
  });
});

describe("a folder project the owner gives a repository", () => {
  async function given(folder = at("app")) {
    const pair = await setup();
    const { board, machine } = pair;
    const project = board.services.projects.create({ title: "App", onMachine: { machineId: machine.id, folder } });
    const owner = await signInBrowser(board);
    const give = async (repository: string) => {
      const res = await owner.request(`/api/projects/${project.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repository }),
      });
      return { status: res.status, body: (await res.json()) as UpdatedProject & { error?: { message: string } } };
    };
    return { ...pair, project, give, now: () => board.services.projects.get(project.id) };
  }

  it("keeps the folder as its checkout there", async () => {
    const { project, give, now, checkout } = await given();
    expect(await give("https://github.com/acme/app.git")).toMatchObject({ status: 200, body: { note: null } });
    expect(now()).toMatchObject({ repository: "github.com/acme/app", onMachine: null });
    expect(checkout(project.id)).toMatchObject({ state: "ready", path: "~/app" });
  });

  it("stays the folder's while the machine runs something there, saying so", async () => {
    const { runner, machine, project, give, now } = await given();
    const copy = { id: project.id, title: project.title, remote: null, remoteUrl: null, folder: at("app") };
    const there = await runner.services.workingCopies.folderProject(copy);
    const run = runner.services.sail.record({
      automation: "review_prs",
      candidate: { dedupeKey: "there", summary: "review", projectId: there.id },
      dryRun: false,
    })!;
    runner.services.sail.start(run.id);
    const refused = await give("github.com/acme/app");
    expect(refused.status).toBe(409);
    expect(refused.body.error?.message).toContain("Sail is running something for App");
    expect(now()).toMatchObject({ repository: null, onMachine: { machineId: machine.id, folder: at("app") } });

    runner.services.sail.finish(run.id, { status: "succeeded" });
    expect(await give("github.com/acme/app")).toMatchObject({ status: 200, body: { note: null } });
  });

  it("is keyed by it all the same when the folder can't be its checkout or the machine is away, with a note", async () => {
    const subfolder = await given(at("app", "docs"));
    const answer = await subfolder.give("github.com/acme/app");
    expect(answer).toMatchObject({ status: 200, body: { repository: "github.com/acme/app", onMachine: null } });
    expect(answer.body.note).toMatch(/^Its folder on engine couldn't be set: ./);
    expect(subfolder.machineProjects.state(subfolder.machine.id, subfolder.project.id)).toBe("not-set-up");

    const away = await given();
    await away.link(false);
    const offline = await away.give("github.com/acme/app");
    expect(offline).toMatchObject({ status: 200, body: { repository: "github.com/acme/app" } });
    expect(offline.body.note).toMatch(/^Its folder on engine couldn't be set: ./);

    // One removed from the board has no folder to speak of.
    const removed = await given();
    removed.board.services.fleet.remove(removed.machine.id);
    expect(await removed.give("github.com/acme/app")).toMatchObject({ status: 200, body: { note: null } });
  });

  it("doesn't touch the machine for a repository the board refuses", async () => {
    const { board, project, give, now, checkout } = await given();
    board.services.projects.create({ title: "Other", repository: "github.com/acme/app" });
    expect((await give("github.com/acme/app")).status).toBe(409);
    expect(now()).toMatchObject({ repository: null, onMachine: { folder: at("app") } });
    expect(checkout(project.id)).toBeNull();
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
      fleet: { list: () => ({ machines: [{ id: machine.id, connection: "connected" }] }) as never },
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
