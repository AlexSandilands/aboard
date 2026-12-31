import { describe, expect, it, vi } from "vitest";
import type { MachineT3Status, Project } from "@repo/contracts";
import type { T3ShellProject } from "../../integrations/t3/t3.ts";
import { silentFolders } from "../../test/silentFolders.ts";
import { createFolderLooks, type FolderLooks } from "./folderLooks.ts";
import { createTurns } from "./folderReads.ts";
import { createRunnerT3Projects, matchT3Project } from "./t3Projects.ts";

const REPO = "github.com/acme/app";
const t3 = (id: string, workspaceRoot: string, title = id): T3ShellProject => ({ id, title, workspaceRoot });
/** Each T3 project folder's repository, as git would read it there. */
const remotes =
  (byFolder: Record<string, string>) =>
  (folder: string): Promise<string | null> =>
    Promise.resolve(byFolder[folder] ?? null);

describe("matchT3Project", () => {
  it("matches the checkout's own folder", async () => {
    const match = await matchT3Project({
      home: "/home/u",
      checkout: "/home/u/code/app",
      remote: REPO,
      storedId: null,
      projects: [t3("other", "/home/u/other"), t3("app", "/home/u/code/app")],
      remoteOf: remotes({}),
    });
    expect(match).toEqual({ project: t3("app", "/home/u/code/app"), via: "folder" });
  });

  it("matches another clone of the same repository when no T3 project has the folder", async () => {
    const match = await matchT3Project({
      home: "/home/u",
      checkout: "/home/u/code/app",
      remote: REPO,
      storedId: null,
      projects: [t3("docs", "/home/u/docs"), t3("main", "/home/u/src/app")],
      remoteOf: remotes({ "/home/u/docs": "github.com/acme/docs", "/home/u/src/app": REPO }),
    });
    expect(match).toEqual({ project: t3("main", "/home/u/src/app"), via: "repository" });
  });

  it("finds none when no folder or repository matches", async () => {
    const match = await matchT3Project({
      home: "/home/u",
      checkout: "/home/u/code/app",
      remote: REPO,
      storedId: null,
      projects: [t3("docs", "/home/u/docs")],
      remoteOf: remotes({ "/home/u/docs": "github.com/acme/docs" }),
    });
    expect(match).toBeNull();
  });

  it("prefers the folder's own project over another clone of the repository, wherever they are listed", async () => {
    const remoteOf = vi.fn<(folder: string) => Promise<string | null>>(
      remotes({ "/home/u/src/app": REPO, "/home/u/code/app": REPO }),
    );
    const match = await matchT3Project({
      home: "/home/u",
      checkout: "/home/u/code/app",
      remote: REPO,
      storedId: null,
      projects: [t3("clone", "/home/u/src/app"), t3("own", "/home/u/code/app")],
      remoteOf,
    });
    expect(match).toEqual({ project: t3("own", "/home/u/code/app"), via: "folder" });
    // The folder match needs no git at all.
    expect(remoteOf).not.toHaveBeenCalled();
  });

  it("keeps the stored project while T3 Code still has it, ahead of a repository match", async () => {
    const match = await matchT3Project({
      home: "/home/u",
      checkout: "/home/u/code/app",
      remote: REPO,
      storedId: "stored",
      projects: [t3("clone", "/home/u/src/app"), t3("stored", "/home/u/work/app")],
      remoteOf: remotes({ "/home/u/src/app": REPO, "/home/u/work/app": REPO }),
    });
    expect(match).toEqual({ project: t3("stored", "/home/u/work/app"), via: "repository" });
  });

  it("doesn't match by repository for a project with none", async () => {
    const match = await matchT3Project({
      home: "/home/u",
      checkout: "/home/u/notes",
      remote: null,
      storedId: null,
      projects: [t3("x", "/home/u/x")],
      remoteOf: remotes({ "/home/u/x": REPO }),
    });
    expect(match).toBeNull();
  });

  it("reads no project's folder that can't be looked up in time, and still matches by path", async () => {
    const remoteOf = vi.fn<(folder: string) => Promise<string | null>>(async () => REPO);
    const looks = createFolderLooks({ files: silentFolders("/mnt/nas").files, turn: createTurns() });
    const input = { home: "/home/u", remote: REPO, storedId: null, remoteOf, ms: 50, looks };
    const projects = [t3("gone", "/mnt/nas/app"), t3("app", "/home/u/code/app")];
    expect((await matchT3Project({ ...input, checkout: "/home/u/code/app", projects }))?.project.id).toBe("app");
    // Any of them may be the one, so it can't say there is none.
    await expect(matchT3Project({ ...input, checkout: "/home/u/other", projects })).rejects.toThrow(/didn't answer/);
    const stored = await matchT3Project({ ...input, storedId: "gone", checkout: "/home/u/other", projects });
    expect(stored?.project.id).toBe("gone");
    expect(remoteOf).not.toHaveBeenCalled();
  });

  it("still matches a project whose drive has gone silent since it was last seen there", async () => {
    const drive = silentFolders();
    const looks = createFolderLooks({ files: drive.files, turn: createTurns() });
    const input = { home: "/home/u", remote: REPO, storedId: null, remoteOf: remotes({}), ms: 50, looks };
    const checkout = "/mnt/nas/app";
    const projects = [t3("other", "/home/u/other"), t3("app", `${checkout}/`)];
    expect((await matchT3Project({ ...input, checkout, projects }))?.project.id).toBe("app");
    drive.silence("/mnt/nas");
    expect((await matchT3Project({ ...input, checkout, projects }))?.project.id).toBe("app");
  });

  it.skipIf(process.platform === "win32")(
    "reads no folder macOS would ask about, unless the checkout is in it",
    async () => {
      const clone = t3("clone", "/Users/u/Documents/app");
      const match = async (checkout: string) => {
        const remoteOf = vi.fn<(folder: string) => Promise<string | null>>(async () => REPO);
        const input = { remote: REPO, storedId: null, projects: [clone], remoteOf, home: "/Users/u" };
        const found = await matchT3Project({ ...input, checkout, platform: "darwin" });
        return [found?.project.id ?? null, remoteOf.mock.calls.length];
      };
      expect(await match("/Users/u/Projects/app")).toEqual([null, 0]);
      expect(await match("/Users/u/Documents/other")).toEqual(["clone", 1]);
    },
  );
});

describe("createRunnerT3Projects", () => {
  const BOARD_ID = "board-app";
  const local = (t3ProjectId: string | null): Project =>
    ({ id: "local-app", title: "App", workspaceRoot: "/home/u/code/app", t3ProjectId }) as Project;

  const setup = (opts: {
    stored?: string | null;
    projects?: T3ShellProject[];
    status?: MachineT3Status;
    checkout?: string | null;
    looks?: FolderLooks;
  }) => {
    let own = local(opts.stored ?? null);
    const projects = [...(opts.projects ?? [])];
    const setT3Project = vi.fn<(projectId: string, id: string | null) => Project>((_, id) => {
      own = { ...own, t3ProjectId: id };
      return own;
    });
    const createProject = vi.fn<(input: { title: string; workspaceRoot: string }) => Promise<T3ShellProject>>(
      async (input) => {
        const made = t3("made", input.workspaceRoot, input.title);
        projects.push(made);
        return made;
      },
    );
    const service = createRunnerT3Projects({
      services: () =>
        ({
          workingCopies: {
            projectFor: () => own,
            checkoutOf: () => (opts.checkout === undefined ? "/home/u/code/app" : opts.checkout),
            boardProjects: () => [
              {
                boardId: BOARD_ID,
                project: own,
                remoteUrl: "git@github.com:acme/app.git",
                checkout: "/home/u/code/app",
              },
            ],
          },
          projects: { setT3Project },
        }) as never,
      t3: { liveProjects: async () => projects, createProject },
      t3Status: () => opts.status ?? { state: "connected", detail: null },
      runGit: async (_args, cwd) =>
        cwd === "/home/u/src/app"
          ? { code: 0, stdout: "https://github.com/acme/app.git\n", stderr: "" }
          : { code: 1, stdout: "", stderr: "" },
      home: "/home/u",
      ...(opts.looks ? { looks: opts.looks } : {}),
    });
    return { service, setT3Project, createProject, current: () => own };
  };
  const project = { id: BOARD_ID, remote: REPO };

  it("reports a folder match and stores it on the runner's copy", async () => {
    const { service, setT3Project } = setup({ projects: [t3("t-app", "/home/u/code/app", "app")] });
    expect(await service.state(project, "engine")).toEqual({
      state: "in-t3",
      t3Project: { id: "t-app", title: "app", path: "~/code/app" },
      via: "folder",
      canAdd: false,
      detail: null,
    });
    expect(setT3Project).toHaveBeenCalledWith("local-app", "t-app");
  });

  it("matches another clone by its origin, read with git", async () => {
    const { service } = setup({ projects: [t3("main", "/home/u/src/app", "app-main")] });
    const answer = await service.state(project, "engine");
    expect(answer.state).toBe("in-t3");
    expect(answer.via).toBe("repository");
    expect(answer.t3Project?.path).toBe("~/src/app");
  });

  it("offers Add when T3 Code has none, and a stored one T3 lost reads as gone", async () => {
    expect((await setup({}).service.state(project, "engine")).state).toBe("not-in-t3");
    const gone = await setup({ stored: "deleted" }).service.state(project, "engine");
    expect(gone).toMatchObject({ state: "gone", canAdd: true });
  });

  it("offers no Add, and makes none, while a folder that doesn't answer hides a clone listed after it", async () => {
    const projects = [t3("stuck", "/mnt/nas/docs"), t3("clone", "/home/u/src/app")];
    const looks = createFolderLooks({ files: silentFolders("/mnt/nas").files, turn: createTurns() });
    const { service, setT3Project, createProject, current } = setup({ projects, looks });
    const copy = { ...project, title: "App", remoteUrl: null } as never;

    expect(await service.state(project, "engine")).toMatchObject({
      state: "unavailable",
      canAdd: false,
      detail: expect.stringMatching(/didn't answer/),
    });
    await expect(service.add(copy, "engine")).rejects.toThrow(/didn't answer/);
    await expect(service.findForLaunch(current(), projects)).rejects.toThrow(/didn't answer/);
    expect(createProject).not.toHaveBeenCalled();
    expect(setT3Project).not.toHaveBeenCalled();
  });

  it("adds the first project to an empty T3 Code while another read is stuck", async () => {
    const turns = createTurns();
    void turns(() => new Promise<never>(() => {}), Date.now());
    const { service, createProject } = setup({ looks: createFolderLooks({ turn: turns }) });
    const copy = { ...project, title: "App", remoteUrl: null } as never;

    expect(await service.state(project, "engine")).toMatchObject({ state: "not-in-t3", canAdd: true });
    expect(await service.add(copy, "engine")).toMatchObject({ state: "in-t3", t3Project: { id: "made" } });
    expect(createProject).toHaveBeenCalledTimes(1);
  });

  it("can't add over a read-only connection, and says why", async () => {
    const answer = await setup({ status: { state: "read-only", detail: null } }).service.state(project, "engine");
    expect(answer.canAdd).toBe(false);
    expect(answer.detail).toMatch(/can only read/);
  });

  it("says T3 Code isn't connected without asking it", async () => {
    const answer = await setup({ status: { state: "not-connected", detail: null } }).service.state(project, "engine");
    expect(answer).toMatchObject({ state: "not-connected", detail: "T3 Code on engine isn't connected" });
  });

  it("needs the checkout chosen first", async () => {
    const answer = await setup({ checkout: null }).service.state(project, "engine");
    expect(answer).toMatchObject({ state: "unavailable", detail: "Choose the project's folder on engine first" });
  });

  it("adds the checkout under the board's title, and never makes a second one", async () => {
    const { service, createProject, current } = setup({});
    const added = await service.add({ id: BOARD_ID, title: "App", remote: REPO, remoteUrl: null }, "engine");
    expect(createProject).toHaveBeenCalledWith({ title: "App", workspaceRoot: "/home/u/code/app" });
    expect(added).toMatchObject({ state: "in-t3", via: "folder", t3Project: { id: "made" } });
    expect(current().t3ProjectId).toBe("made");
    await service.add({ id: BOARD_ID, title: "App", remote: REPO, remoteUrl: null }, "engine");
    expect(createProject).toHaveBeenCalledTimes(1);
  });

  it("starts a launch in the checkout's own folder once T3 Code has it, over a stored match to another clone", async () => {
    const { service, setT3Project } = setup({ stored: "main" });
    const own = t3("own", "/home/u/code/app");
    expect(await service.findForLaunch(local("main"), [t3("main", "/home/u/src/app"), own])).toEqual(own);
    expect(setT3Project).toHaveBeenCalledWith("local-app", "own");
  });

  it("makes one project for two Adds at once", async () => {
    const { service, createProject } = setup({});
    const app = { id: BOARD_ID, title: "App", remote: REPO, remoteUrl: null };
    const [a, b] = await Promise.all([service.add(app, "engine"), service.add(app, "engine")]);
    expect(createProject).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
  });

  it("finds another clone for a launch, and names where to add one when there is none", async () => {
    const { service, setT3Project } = setup({ projects: [t3("main", "/home/u/src/app")] });
    expect(await service.findForLaunch(local(null), [t3("main", "/home/u/src/app")])).toEqual(
      t3("main", "/home/u/src/app"),
    );
    expect(setT3Project).toHaveBeenCalledWith("local-app", "main");
    expect(service.missingSentence(local(null))).toBe(
      "App isn't a project in T3 Code here yet; add it under Settings › Projects",
    );
    expect(service.missingSentence(local("gone"))).toMatch(/was removed; add it again/);
  });
});
