import { describe, expect, it } from "vitest";
import { SETTINGS_PAGE_IDS } from "./settingsNav.logic";
import {
  filterProjects,
  filterScopeOptions,
  isScopedPage,
  overridingProjects,
  pageProject,
  scopeProject,
  scopeProjects,
  scopeSearch,
  shortRepository,
  usesScopeSearch,
} from "./settingsScope.logic";

const project = (id: string, position: string, archivedAt: string | null = null) => ({ id, position, archivedAt });

describe("isScopedPage", () => {
  it("is only the Projects page", () => {
    expect(SETTINGS_PAGE_IDS.filter((page) => isScopedPage(page))).toEqual(["projects"]);
    expect(isScopedPage(null)).toBe(false);
  });
});

describe("scopeProject", () => {
  const projects = [project("a", "1"), project("b", "2", "2026-01-01T00:00:00.000Z")];

  it("reads a missing, unknown or archived id as All projects", () => {
    expect(scopeProject(projects, undefined)).toBeNull();
    expect(scopeProject(projects, "gone")).toBeNull();
    expect(scopeProject(projects, "b")).toBeNull();
    expect(scopeProject(undefined, "a")).toBeNull();
  });
});

describe("scopeProjects", () => {
  it("lists live projects in sidebar order", () => {
    const list = scopeProjects([project("c", "3"), project("a", "1"), project("x", "2", "2026-01-01T00:00:00.000Z")]);
    expect(list.map((p) => p.id)).toEqual(["a", "c"]);
  });
});

describe("usesScopeSearch", () => {
  it("switches to a search box past six projects", () => {
    expect(usesScopeSearch(6)).toBe(false);
    expect(usesScopeSearch(7)).toBe(true);
  });
});

describe("filterProjects", () => {
  const projects = [
    { title: "Storefront", repository: "github.com/acme/web" },
    { title: "Notes", repository: null },
  ];
  it("matches a name or a repository, ignoring case and spaces", () => {
    const found = (query: string) => filterProjects(projects, query).map((p) => p.title);
    expect(found(" STORE ")).toEqual(["Storefront"]);
    expect(found("acme/")).toEqual(["Storefront"]);
    expect(found("null")).toEqual([]);
    expect(found("")).toEqual(["Storefront", "Notes"]);
  });
});

describe("shortRepository", () => {
  it("leaves out GitHub's host, and no other", () => {
    expect(shortRepository("github.com/acme/web")).toBe("acme/web");
    expect(shortRepository("gitlab.com/acme/web")).toBe("gitlab.com/acme/web");
  });
});

describe("filterScopeOptions", () => {
  const options = [{ label: "All projects" }, { label: "Storefront" }, { label: "Billing" }];

  it("matches titles ignoring case and spaces", () => {
    expect(filterScopeOptions(options, "  STORE ").map((o) => o.label)).toEqual(["Storefront"]);
  });
});

describe("scopeSearch", () => {
  it("carries a project and drops none", () => {
    expect(scopeSearch("a")).toEqual({ project: "a" });
    expect(scopeSearch(null)).toEqual({});
    expect(scopeSearch(undefined)).toEqual({});
  });
});

describe("overridingProjects", () => {
  it("lists the live projects that set their own value, in sidebar order", () => {
    const projects = [
      { ...project("c", "3"), planSkill: { source: "builtin" } },
      { ...project("a", "1"), planSkill: { source: "builtin" }, reviewModel: null },
      { ...project("b", "2"), planSkill: null },
      { ...project("x", "0", "2026-01-01T00:00:00.000Z"), planSkill: { source: "builtin" } },
    ];
    expect(overridingProjects(projects, "planSkill").map((p) => p.id)).toEqual(["a", "c"]);
    expect(overridingProjects(projects, "reviewModel")).toEqual([]);
    expect(overridingProjects(undefined, "reviewSkill")).toEqual([]);
  });
});

describe("pageProject", () => {
  const projects = [{ id: "a" }, { id: "b" }];
  it("opens the first project when none is asked for, or the one asked for is gone", () => {
    expect(pageProject(projects, undefined)?.id).toBe("a");
    expect(pageProject(projects, "gone")?.id).toBe("a");
    expect(pageProject(projects, "b")?.id).toBe("b");
    expect(pageProject([], undefined)).toBeNull();
  });
});
