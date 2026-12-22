import type { Project } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { noticedRemote, remoteNotice } from "./folderRemote.logic";

const folder = (remote: string | null): Pick<Project, "id" | "repository" | "onMachine"> => ({
  id: "notes",
  repository: null,
  onMachine: { machineId: "m", folder: "/srv/notes", remote },
});
const project = (id: string, repository: string | null, archivedAt: string | null = null) => ({
  id,
  title: id,
  repository,
  archivedAt,
});
const elsewhere = { board: { id: "b2", name: "Personal" }, project: { id: "p2", title: "Notes there" } };

describe("noticedRemote", () => {
  it("is the remote of a folder project, and nothing for any other", () => {
    expect(noticedRemote(folder("github.com/acme/notes"))).toBe("github.com/acme/notes");
    expect(noticedRemote(folder(null))).toBeNull();
    expect(noticedRemote({ repository: null, onMachine: { machineId: "m", folder: "/x" } })).toBeNull();
    expect(noticedRemote({ repository: "github.com/acme/app", onMachine: null })).toBeNull();
  });
});

describe("remoteNotice", () => {
  it("says nothing while no remote was seen", () => {
    expect(remoteNotice(folder(null), [], [elsewhere])).toBeNull();
  });

  it("offers to key the project by its remote when no project has it", () => {
    expect(remoteNotice(folder("github.com/acme/notes"), [project("other", "github.com/acme/app")], [])).toEqual({
      kind: "key",
      remote: "github.com/acme/notes",
    });
  });

  it("asks the user about a remote whose host may be an SSH alias, unless a project has it", () => {
    const alias = "github-work/acme/notes";
    expect(remoteNotice(folder(alias), [], [])).toEqual({ kind: "alias", remote: alias });
    expect(remoteNotice(folder(alias), [project("live", alias)], [])).toMatchObject({ kind: "here" });
    expect(remoteNotice(folder(alias), [], [elsewhere])).toMatchObject({ kind: "elsewhere" });
  });

  it("names this board's project of the repository, an active one first, before any on another board", () => {
    const projects = [
      project("old", "github.com/acme/notes", "2026-01-01T00:00:00.000Z"),
      project("live", "github.com/acme/notes"),
    ];
    expect(remoteNotice(folder("github.com/acme/notes"), projects, [elsewhere])).toEqual({
      kind: "here",
      remote: "github.com/acme/notes",
      project: { id: "live", title: "live" },
    });
    expect(remoteNotice(folder("github.com/acme/notes"), projects.slice(0, 1), [])).toMatchObject({
      kind: "here",
      project: { id: "old" },
    });
  });

  it("offers the board that has the repository's project", () => {
    expect(remoteNotice(folder("github.com/acme/notes"), [], [elsewhere])).toEqual({
      kind: "elsewhere",
      remote: "github.com/acme/notes",
      found: elsewhere,
    });
  });

  it("offers no re-key while the other boards are unknown, but still names this board's project", () => {
    expect(remoteNotice(folder("github.com/acme/notes"), [], null)).toBeNull();
    expect(
      remoteNotice(folder("github.com/acme/notes"), [project("live", "github.com/acme/notes")], null),
    ).toMatchObject({ kind: "here", project: { id: "live" } });
  });
});
