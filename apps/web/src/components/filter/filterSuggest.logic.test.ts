import type { TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { choicesOf, suggest, type Suggestion } from "./filterSuggest.logic";
import type { FilterNames } from "./filterTerms.logic";

const task = (overrides: Partial<TaskSummary>) =>
  ({
    id: "t",
    kind: "task",
    projectId: "p1",
    status: "backlog",
    suggestedModel: null,
    sail: null,
    blocked: false,
    priority: false,
    manual: false,
    labels: [],
    links: [],
    attention: [],
    archivedAt: null,
    parent: null,
    progress: { done: 0, total: 0 },
    ...overrides,
  }) as TaskSummary;

const names: FilterNames = {
  labels: ["backend", "bug", "docs", "ui"],
  epics: [{ id: "e41", number: 41, title: "One-page checkout" }],
  projects: [{ id: "p1", title: "Web shop" }],
};
const all = [
  task({ labels: ["bug", "ui"], status: "review" }),
  task({ labels: ["bug"], projectId: "p2" }),
  task({ kind: "epic", labels: ["docs"] }),
];
const tasks = { all, scoped: all };

const said = (option: Suggestion) =>
  option.kind === "term" ? option.code : option.kind === "key" ? option.text : "search";
const offered = (text: string) => suggest(text, names, tasks).groups.flatMap((group) => group.options.map(said));

describe("choicesOf", () => {
  it("has the labels by use, and counts tasks but not epics", () => {
    expect(choicesOf("label", names, tasks).map(({ value, count }) => [value, count])).toEqual([
      ["bug", 2],
      ["ui", 1],
      ["backend", 0],
      ["docs", 0],
    ]);
  });

  it("counts within the chosen projects, but for the projects", () => {
    const scoped = { all, scoped: all.slice(0, 1) };
    expect(choicesOf("label", names, scoped)[0]!.count).toBe(1);
    expect(choicesOf("project", names, { all, scoped: [] })[0]!.count).toBe(1);
  });
});

describe("suggest", () => {
  it("has nothing between words", () => {
    expect(suggest("", names, tasks).groups).toEqual([]);
    expect(suggest("label:bug ", names, tasks).groups).toEqual([]);
  });

  it("offers a key's values, the best match first and without those typed", () => {
    expect(offered("label:b")).toEqual(["label:bug", "label:backend"]);
    expect(offered("label:bug,").slice(0, 2)).toEqual(["label:ui", "label:backend"]);
    expect(offered("-status:in")).toEqual(["-status:in-progress"]);
    expect(offered("epic:check")).toEqual(["epic:#41"]);
    expect(offered("-is:a")).not.toContain("-is:archived");
  });

  it("keeps the values before a comma", () => {
    const [option] = suggest("label:bug,u", names, tasks).groups[0]!.options;
    expect(option).toMatchObject({ term: { key: "label", values: ["bug", "ui"], not: false } });
  });

  it("takes a time of one's own", () => {
    expect(offered("updated:<14d")).toEqual(["updated:<14d"]);
    expect(offered("updated:").length).toBe(4);
  });

  it("says when there is no such value or key, and what was meant", () => {
    expect(suggest("status:reviw", names, tasks).note).toEqual({
      kind: "no-value",
      key: "status",
      value: "reviw",
      use: { key: "status", values: ["review"], not: false },
    });
    expect(suggest("lable:bug", names, tasks).note).toEqual({ kind: "no-key", key: "lable", use: "label" });
    expect(suggest("label:", names, tasks).note).toBeNull();
  });

  it("searches for a plain word first, then offers what it could be", () => {
    expect(offered("rev")).toEqual(["search", "status:review"]);
    expect(offered("sta")).toEqual(["search", "status:"]);
    expect(offered("-")).toContain("-label:");
    expect(offered('"one')).toEqual(["search"]);
  });
});
