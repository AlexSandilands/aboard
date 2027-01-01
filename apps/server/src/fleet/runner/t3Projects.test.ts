import { describe, expect, it, vi } from "vitest";
import type { MachineT3Status, Project } from "@repo/contracts";
import type { T3ShellProject } from "../../integrations/t3/t3.ts";
import { type FolderLooks } from "./folderLooks.ts";
import { createRunnerT3Projects, matchT3Project } from "./t3Projects.ts";

const REPO = "github.com/acme/app";
const t3 = (id: string, workspaceRoot: string, title = id): T3ShellProject => ({ id, title, workspaceRoot });

describe("matchT3Project", () => {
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

  it("starts a launch in the checkout's own folder once T3 Code has it, over a stored match to another clone", async () => {
    const { service, setT3Project } = setup({ stored: "main" });
    const own = t3("own", "/home/u/code/app");
    expect(await service.findForLaunch(local("main"), [t3("main", "/home/u/src/app"), own])).toEqual(own);
    expect(setT3Project).toHaveBeenCalledWith("local-app", "own");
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
