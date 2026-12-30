import { TICKET_SYSTEM_PRESETS } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  filterBrowseEntries,
  filterItems,
  isPathQuery,
  asksWhenToCheck,
  issueImportRow,
  newTaskCheckFlags,
  newTaskKeys,
  newTaskNote,
  movedTaskRow,
  normalizeDescription,
  queryForEntry,
  queryForParent,
  resolveSubmitPath,
  splitBrowseQuery,
  startsBrowseFromRoot,
  taskSearchTerms,
  trimTrailingSeparators,
} from "./palette.logic";

const systems = [TICKET_SYSTEM_PRESETS[0]!.system];

describe("isPathQuery", () => {
  it("recognises POSIX, home, UNC and drive paths", () => {
    for (const value of ["~", "~/", "~\\foo", "/usr", "\\\\server\\share", "C:", "c:\\Code", "D:/x"]) {
      expect(isPathQuery(value)).toBe(true);
    }
    for (const value of ["", "foo", "my project", "./rel"]) {
      expect(isPathQuery(value)).toBe(false);
    }
  });
});

describe("startsBrowseFromRoot", () => {
  it("needs a separator after ~ or a drive", () => {
    for (const value of ["~/", "~\\", "/", "\\", "C:\\", "c:/"]) expect(startsBrowseFromRoot(value, true)).toBe(true);
    for (const value of ["~", "C:", "a:b", "#12", "go"]) expect(startsBrowseFromRoot(value, true)).toBe(false);
  });

  it("never browses where folders can't be browsed, as on a remote board", () => {
    for (const value of ["~/", "/", "C:\\"]) expect(startsBrowseFromRoot(value, false)).toBe(false);
  });
});

describe("splitBrowseQuery", () => {
  it.each([
    ["~/", { directory: "~/", leaf: "" }],
    ["~", { directory: "~", leaf: "" }],
    ["~/Co", { directory: "~/", leaf: "Co" }],
    ["~\\Code\\fo", { directory: "~\\Code\\", leaf: "fo" }],
    ["C:\\Code\\foo", { directory: "C:\\Code\\", leaf: "foo" }],
    ["C:/Code/foo", { directory: "C:/Code/", leaf: "foo" }],
    ["C:\\Code/foo", { directory: "C:\\Code/", leaf: "foo" }],
    ["C:", { directory: "C:\\", leaf: "" }],
    ["C:\\", { directory: "C:\\", leaf: "" }],
    ["/", { directory: "/", leaf: "" }],
    ["/home/al", { directory: "/home/", leaf: "al" }],
  ])("%s", (query, expected) => {
    expect(splitBrowseQuery(query)).toEqual(expected);
  });
});

describe("filterBrowseEntries", () => {
  const entries = [{ name: "Code" }, { name: "code-old" }, { name: ".config" }, { name: "Documents" }];
  it("matches the leaf case-insensitively by prefix", () => {
    expect(filterBrowseEntries(entries, "co").map((e) => e.name)).toEqual(["Code", "code-old"]);
    expect(filterBrowseEntries(entries, "").map((e) => e.name)).toEqual(["Code", "code-old", "Documents"]);
  });
  it("shows dot-folders only when the leaf starts with a dot", () => {
    expect(filterBrowseEntries(entries, ".").map((e) => e.name)).toEqual([".config"]);
  });
});

describe("queryForEntry", () => {
  it("appends in the user's separator style", () => {
    expect(queryForEntry("~/Co", { name: "Code", fullPath: "/home/a/Code" }, "/home/a")).toBe("~/Code/");
    expect(queryForEntry("C:\\Co", { name: "Code", fullPath: "C:\\Code" }, "C:\\")).toBe("C:\\Code\\");
    expect(queryForEntry("C:/", { name: "Code", fullPath: "C:\\Code" }, "C:\\")).toBe("C:/Code/");
    expect(queryForEntry("~\\", { name: "src", fullPath: "C:\\Users\\a\\src" }, "C:\\Users\\a")).toBe("~\\src\\");
  });
  it("adds the separator a bare ~ or drive is missing", () => {
    expect(queryForEntry("~", { name: "Code", fullPath: "/home/a/Code" }, "/home/a")).toBe("~/Code/");
    expect(queryForEntry("D:", { name: "src", fullPath: "D:\\src" }, "D:\\")).toBe("D:\\src\\");
  });
  it("replaces the query with a drive root from the drive list", () => {
    expect(queryForEntry("/", { name: "D:", fullPath: "D:\\" }, "/")).toBe("D:\\");
  });
});

describe("queryForParent", () => {
  it("adds a trailing separator in the path's style", () => {
    expect(queryForParent("C:\\Users")).toBe("C:\\Users\\");
    expect(queryForParent("C:\\")).toBe("C:\\");
    expect(queryForParent("/home")).toBe("/home/");
    expect(queryForParent("/")).toBe("/");
  });
});

describe("trimTrailingSeparators", () => {
  it("keeps roots intact", () => {
    expect(trimTrailingSeparators("C:\\Code\\")).toBe("C:\\Code");
    expect(trimTrailingSeparators("C:\\")).toBe("C:\\");
    expect(trimTrailingSeparators("C:/")).toBe("C:\\");
    expect(trimTrailingSeparators("/")).toBe("/");
    expect(trimTrailingSeparators("/home/a//")).toBe("/home/a");
  });
});

describe("resolveSubmitPath", () => {
  const listing = {
    path: "C:\\Users\\a",
    parentPath: "C:\\Users",
    entries: [
      { name: "Code", fullPath: "C:\\Users\\a\\Code" },
      { name: "code-old", fullPath: "C:\\Users\\a\\code-old" },
    ],
  };
  it("adds the listed folder when there is no leaf", () => {
    expect(resolveSubmitPath("~\\", listing)).toEqual({ ok: true, path: "C:\\Users\\a" });
  });
  it("adds the exactly named child, preferring case-sensitive matches", () => {
    expect(resolveSubmitPath("~/Code", listing)).toEqual({ ok: true, path: "C:\\Users\\a\\Code" });
    expect(resolveSubmitPath("~/code", listing)).toEqual({ ok: true, path: "C:\\Users\\a\\Code" });
    expect(resolveSubmitPath("~/CODE-OLD", listing)).toEqual({ ok: true, path: "C:\\Users\\a\\code-old" });
  });
  it("rejects missing folders, non-paths and the drive list", () => {
    expect(resolveSubmitPath("~/nope", listing)).toEqual({ ok: false, reason: 'No folder named "nope"' });
    expect(resolveSubmitPath("hello", listing).ok).toBe(false);
    expect(resolveSubmitPath("~/", undefined).ok).toBe(false);
    expect(
      resolveSubmitPath("/", { path: "/", parentPath: null, entries: [{ name: "C:", fullPath: "C:\\" }] }).ok,
    ).toBe(false);
  });
  it("handles POSIX listings", () => {
    const posix = { path: "/home/a", parentPath: "/home", entries: [{ name: "src", fullPath: "/home/a/src" }] };
    expect(resolveSubmitPath("/home/a/src/", { ...posix, path: "/home/a/src", entries: [] })).toEqual({
      ok: true,
      path: "/home/a/src",
    });
    expect(resolveSubmitPath("/home/a/src", posix)).toEqual({ ok: true, path: "/home/a/src" });
  });
});

describe("filterItems", () => {
  const items = [
    { title: "New task…", searchTerms: ["create", "capture"] },
    { title: "Add project…", searchTerms: ["folder", "workspace"] },
    { title: "Go to project…", searchTerms: ["jump", "filter"] },
  ];
  it("requires every token and ranks title prefixes first", () => {
    expect(filterItems(items, "project").map((i) => i.title)).toEqual(["Add project…", "Go to project…"]);
    expect(filterItems(items, "go proj").map((i) => i.title)).toEqual(["Go to project…"]);
    expect(filterItems(items, "folder").map((i) => i.title)).toEqual(["Add project…"]);
  });
  it("finds tasks by #number", () => {
    const tasks = [
      { title: "Fix login", searchTerms: taskSearchTerms({ number: 12, title: "Fix login" }, "web") },
      { title: "Ship 12 things", searchTerms: taskSearchTerms({ number: 3, title: "Ship 12 things" }, "web") },
      { title: "Other", searchTerms: taskSearchTerms({ number: 123, title: "Other" }, "web") },
    ];
    expect(filterItems(tasks, "#12").map((t) => t.title)).toEqual(["Fix login", "Other"]);
    expect(filterItems(tasks, "12")[0]?.title).toBe("Fix login");
  });
  it("finds tasks by label", () => {
    const tasks = [
      {
        title: "Fix login",
        searchTerms: taskSearchTerms({ number: 1, title: "Fix login", labels: ["backend"] }, "web"),
      },
      { title: "Header", searchTerms: taskSearchTerms({ number: 2, title: "Header", labels: ["ui"] }, "web") },
    ];
    expect(filterItems(tasks, "backend").map((t) => t.title)).toEqual(["Fix login"]);
  });
});

describe("normalizeDescription", () => {
  it("treats blank input as not set", () => {
    expect(normalizeDescription("")).toBeUndefined();
    expect(normalizeDescription("  \n\t ")).toBeUndefined();
  });
});

describe("issueImportRow", () => {
  it("offers to import a ticket key, a ticket URL and a GitHub issue", () => {
    expect(issueImportRow("PROJ-123", "backlog", systems)).toMatchObject({
      sourceUrl: "PROJ-123",
      title: "Import PROJ-123 from Jira",
    });
    expect(issueImportRow("  https://jira.example.com/browse/PROJ-9 ", "backlog", systems)).toMatchObject({
      sourceUrl: "https://jira.example.com/browse/PROJ-9",
      title: "Import PROJ-9 from Jira",
    });
    expect(issueImportRow("https://github.com/acme/app/issues/45", "backlog")).toMatchObject({
      title: "Import acme/app#45 from GitHub",
      description: "Fills in the title, description and labels",
    });
  });

  it("offers to import a GitHub milestone as an epic", () => {
    expect(issueImportRow(" https://ghe.example.com/team/svc/milestone/3 ", "backlog")).toEqual({
      sourceUrl: "https://ghe.example.com/team/svc/milestone/3",
      title: "Import team/svc milestone 3 from GitHub",
      description: "Imports it as an epic of its open issues",
      epic: true,
    });
    expect(issueImportRow("https://github.com/acme/app/milestones", "backlog")).toBeNull();
    expect(issueImportRow("https://github.com/acme/app/milestone/3", "planned")).toBeNull();
  });

  it("leaves ordinary titles, pull requests and planned tasks alone", () => {
    expect(issueImportRow("Fix PROJ-123 login", "backlog", systems)).toBeNull();
    expect(issueImportRow("https://github.com/acme/app/pull/45", "backlog")).toBeNull();
    expect(issueImportRow("PROJ-123", "backlog")).toBeNull();
    expect(issueImportRow("UTF-8", "backlog", systems)).toBeNull();
    expect(issueImportRow("PROJ-123", "planned", systems)).toBeNull();
  });
});

describe("newTaskCheckFlags", () => {
  const kind = { flow: "backlog", manual: false, issue: null } as const;

  it("sends the choice for a task, also one imported from an issue", () => {
    const issue = issueImportRow("https://github.com/acme/app/issues/45", "backlog");
    for (const task of [kind, { ...kind, issue }]) {
      expect(asksWhenToCheck(task)).toBe(true);
      expect(newTaskCheckFlags("never", task)).toEqual({ autoMerge: true, mockupFirst: false });
      expect(newTaskCheckFlags(null, task)).toEqual({});
    }
  });

  it("sends nothing it no longer shows: for a milestone, an epic or a manual task", () => {
    const issue = issueImportRow("https://github.com/acme/app/milestone/3", "backlog");
    for (const task of [
      { ...kind, issue },
      { ...kind, flow: "epic" as const },
      { ...kind, manual: true },
    ]) {
      expect(asksWhenToCheck(task)).toBe(false);
      expect(newTaskCheckFlags("never", task)).toEqual({});
      expect(newTaskCheckFlags("mockup_first", task)).toEqual({});
    }
  });
});

describe("newTaskKeys", () => {
  const title = { flow: "backlog", inDescription: false, phone: false, mod: "Ctrl" } as const;

  it("shows the keys that work in the title", () => {
    expect(newTaskKeys(title)).toEqual({ create: "Enter", another: "Shift+Enter" });
  });

  it("adds the modifier in the description, where Enter is a new line", () => {
    expect(newTaskKeys({ ...title, inDescription: true })).toEqual({
      create: "Ctrl+Enter",
      another: "Ctrl+Shift+Enter",
    });
    expect(newTaskKeys({ ...title, inDescription: true, mod: "⌘" }).create).toBe("⌘+Enter");
  });

  it("offers another only for a task in Backlog", () => {
    for (const flow of ["planned", "epic"] as const) {
      expect(newTaskKeys({ ...title, flow })).toEqual({ create: "Enter", another: null });
    }
  });

  it("shows none on a phone", () => {
    for (const inDescription of [false, true]) {
      expect(newTaskKeys({ ...title, inDescription, phone: true })).toEqual({ create: null, another: null });
    }
  });
});

describe("newTaskNote", () => {
  it("says nothing for an ordinary task or a new epic", () => {
    expect(newTaskNote({ flow: "backlog", manual: false }, null)).toBeNull();
    expect(newTaskNote({ flow: "epic", manual: false }, null)).toBeNull();
  });

  it("names the epic a task goes in", () => {
    expect(newTaskNote({ flow: "backlog", manual: true }, "#40 Checkout")).toBe("In epic #40 Checkout");
  });

  it("says that the plan editor comes next, but not for a manual task, which has none", () => {
    expect(newTaskNote({ flow: "planned", manual: false }, null)).toBe("Opens the plan editor next");
    expect(newTaskNote({ flow: "planned", manual: true }, null)).toBeNull();
  });
});

describe("tasks that moved between boards", () => {
  const pointer = {
    taskId: "t1",
    number: 12,
    numberPrefix: "",
    title: "Fix login",
    board: { id: "b2", name: "Personal" },
    toNumber: 57,
    toNumberPrefix: "",
    at: "2026-12-15T10:00:00.000Z",
  };

  it("finds a task that came with a new number by the one it had", () => {
    const tasks = [
      {
        title: "Fix login",
        searchTerms: taskSearchTerms(
          { number: 57, title: "Fix login", movedFrom: { board: "Main", number: 12, numberPrefix: "", at: "" } },
          "web",
        ),
      },
    ];
    expect(filterItems(tasks, "#12").map((t) => t.title)).toEqual(["Fix login"]);
    expect(filterItems(tasks, "#57").map((t) => t.title)).toEqual(["Fix login"]);
  });

  it("leads from a task that left to where it is now", () => {
    const now = {
      boardId: "b2",
      boardName: "Personal",
      taskId: "t1",
      number: 57,
      numberPrefix: "",
      path: "/b/b2/?task=t1",
    };
    expect(movedTaskRow({ pointer, now })).toEqual({
      title: "Fix login",
      label: "#12",
      searchTerms: ["#12", "12", "Fix login"],
      description: "Moved to Personal as #57",
      path: "/b/b2/?task=t1",
    });
    expect(movedTaskRow({ pointer, now: null })).toMatchObject({
      description: "Moved to Personal as #57, which can't be opened",
      path: null,
    });
  });
});
