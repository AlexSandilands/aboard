import { describe, expect, it } from "vitest";
import {
  addedFolderToast,
  addProjectSources,
  canBrowseFolders,
  folderRepositoryNote,
  projectFromGitHub,
  projectFromGitUrl,
  projectFromName,
} from "./addProject.logic";

describe("canBrowseFolders", () => {
  const machines = [{ instanceId: "other" }, { instanceId: "mine" }, { instanceId: null }];

  it("lets a browser on the board's own computer browse", () => {
    expect(canBrowseFolders({ local: true, thisComputer: null, machines: undefined })).toBe(true);
  });

  it("lets the desktop app browse once its computer is one of the board's machines", () => {
    expect(canBrowseFolders({ local: false, thisComputer: "mine", machines })).toBe(true);
  });

  it("doesn't let the desktop app browse while its computer hasn't joined", () => {
    expect(canBrowseFolders({ local: false, thisComputer: "mine", machines: [{ instanceId: "other" }] })).toBe(false);
    expect(canBrowseFolders({ local: undefined, thisComputer: "mine", machines: undefined })).toBe(false);
  });

  it("doesn't let a browser on a remote board browse", () => {
    expect(canBrowseFolders({ local: false, thisComputer: null, machines })).toBe(false);
    // Not answered yet, or unreadable: not local.
    expect(canBrowseFolders({ local: undefined, thisComputer: null, machines })).toBe(false);
  });
});

describe("addProjectSources", () => {
  it("lists New project, Local folder, Git URL and GitHub repository, in that order", () => {
    expect(addProjectSources(true).map((row) => row.kind)).toEqual([
      "new-name",
      "local-folder",
      "git-url",
      "github-repo",
    ]);
  });

  it("leaves the local folder out where folders can't be browsed", () => {
    expect(addProjectSources(false).map((row) => row.kind)).toEqual(["new-name", "git-url", "github-repo"]);
  });
});

describe("projectFromName", () => {
  it("takes the trimmed name, and nothing while blank", () => {
    expect(projectFromName(" Garden ")).toEqual({ title: "Garden" });
    expect(projectFromName("  ")).toBeNull();
  });
});

describe("projectFromGitUrl", () => {
  it("takes a repository's address in any form", () => {
    for (const address of ["github.com/Acme/App", "git@github.com:Acme/App.git", "https://github.com/acme/app"]) {
      expect(projectFromGitUrl(address)).toEqual({ ok: true, input: { repository: "github.com/acme/app" } });
    }
    expect(projectFromGitUrl("https://gitlab.com/group/sub/app.git")).toEqual({
      ok: true,
      input: { repository: "gitlab.com/group/sub/app" },
    });
  });

  it("says why anything else can't be added", () => {
    expect(projectFromGitUrl("")).toEqual({ ok: false, reason: "Type a repository address" });
    for (const text of ["Garden", "acme/app", "~/code/app"]) expect(projectFromGitUrl(text).ok).toBe(false);
  });
});

describe("projectFromGitHub", () => {
  it("saves owner/repo as github.com/owner/repo", () => {
    expect(projectFromGitHub("Acme/App")).toEqual({ ok: true, input: { repository: "github.com/acme/app" } });
    expect(projectFromGitHub(" acme/app.git/ ")).toEqual({ ok: true, input: { repository: "github.com/acme/app" } });
  });

  it("takes a GitHub address pasted in", () => {
    expect(projectFromGitHub("https://github.com/acme/app/pull/3")).toEqual({
      ok: true,
      input: { repository: "github.com/acme/app" },
    });
  });

  it("refuses another host, a bare name or a path", () => {
    for (const text of [
      "",
      "app",
      "gitlab.com/group/app",
      "gitlab.com/app",
      "github.com/acme",
      "acme/app/extra",
      "../app",
    ]) {
      expect(projectFromGitHub(text).ok).toBe(false);
    }
  });
});

describe("a folder that is a checkout", () => {
  const repository = "github.com/acme/app";

  it("says before it is added whose project it becomes", () => {
    expect(folderRepositoryNote(repository, [{ title: "Notes", repository: null }])).toMatch(
      /^The project is known by/,
    );
    expect(folderRepositoryNote(repository, [{ title: "App", repository }])).toMatch(
      /^App is this repository's project/,
    );
    const alias = "github.com-work/acme/app";
    expect(folderRepositoryNote(alias, [])).toMatch(/the project is known by this folder/);
    expect(folderRepositoryNote(alias, [{ title: "App", repository: alias }])).toMatch(/^App is this repository's/);
  });

  it("says once it is added whether the project was there, and what is up with its folder", () => {
    const project = { title: "App", repository };
    expect(addedFolderToast({ ...project, outcome: "added", note: null })).toEqual({
      type: "success",
      title: "Project added",
      description: "App",
    });
    expect(addedFolderToast({ ...project, outcome: "restored", note: null }).title).toBe("Project restored");
    expect(
      addedFolderToast({ ...project, outcome: "existing", note: "Its folder on shuttle is still /srv/app" }),
    ).toEqual({
      type: "info",
      title: "Already on the board",
      description: "App is the project of github.com/acme/app. Its folder on shuttle is still /srv/app",
    });
  });
});
