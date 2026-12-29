import type { TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { withArchived } from "~/components/board/board.logic";
import { choicesOf, labelsInUse, suggest, type CountedTasks, type Suggestion } from "./filterSuggest.logic";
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
      ["docs", null],
    ]);
  });

  it("counts within the chosen projects, but for the projects and what is in progress in all of them", () => {
    const scoped = { all, scoped: all.slice(0, 1) };
    const active = (counted: CountedTasks) => choicesOf("is", names, counted).find((c) => c.value === "active")!.count;
    expect(active({ all: [task({ status: "in_progress" })], scoped: [] })).toBe(1);
    expect(choicesOf("label", names, scoped)[0]!.count).toBe(1);
    expect(choicesOf("project", names, { all, scoped: [] })[0]!.count).toBe(1);
  });

  it("leaves labels of other projects out of the panel, but for the chosen ones", () => {
    const labels = choicesOf("label", names, { all, scoped: all.slice(1, 2) });
    expect(labelsInUse(labels, new Set()).map((c) => c.value)).toEqual(["bug"]);
    expect(labelsInUse(labels, new Set(["docs"])).map((c) => c.value)).toEqual(["bug", "docs"]);
  });
});

describe("labelsInUse", () => {
  const inUse = (tasksOnPage: ReadonlyArray<TaskSummary>) =>
    labelsInUse(choicesOf("label", names, { all: tasksOnPage, scoped: tasksOnPage }), new Set());

  it("has a label that only epics have, without a number", () => {
    expect(inUse([task({ kind: "epic", labels: ["docs"] })])).toEqual([{ key: "label", value: "docs", count: null }]);
  });

  it("has a label that only archived tasks have while they show", () => {
    const old = [task({ id: "old", labels: ["ui"], archivedAt: "2026-01-01" })];
    const active = [task({ labels: ["bug"] })];
    expect(inUse(withArchived(active, old)).map((c) => c.value)).toEqual(["bug", "ui"]);
    expect(inUse(withArchived(active)).map((c) => c.value)).toEqual(["bug"]);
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
    expect(option).toMatchObject({ term: { key: "label", values: ["bug", "ui"], not: false }, typed: null });
  });

  it("keeps an unknown value before a comma too, and says there is no such thing", () => {
    const { note, groups } = suggest("-label:Nope,bug,u", names, tasks);
    expect(note).toMatchObject({ kind: "wrong-value", wrong: { value: "Nope", why: "unknown" }, use: null });
    expect(groups[0]!.options[0]).toMatchObject({ typed: "-label:Nope,bug,ui" });
    const [option] = suggest('label:"no such",u', names, tasks).groups[0]!.options;
    expect(option).toMatchObject({ typed: 'label:"no such",ui' });
  });

  it("offers no second epic or time", () => {
    const { note, groups } = suggest("epic:#41,", names, tasks);
    expect(groups).toEqual([]);
    expect(note).toMatchObject({ wrong: { why: "one-value" }, use: { values: ["e41"] } });
    expect(suggest("updated:<7d,<", names, tasks).groups).toEqual([]);
    expect(offered("-updated:<7d,").length).toBe(3);
  });

  it("offers no second yes-or-no filter after a comma, but more to leave out", () => {
    const { note, groups } = suggest("is:blocked,pri", names, tasks);
    expect(groups).toEqual([]);
    expect(note).toMatchObject({ wrong: { why: "apart" } });
    expect(offered("-is:blocked,pri")).toEqual(["-is:priority"]);
  });

  it("takes a time of one's own", () => {
    expect(offered("updated:<14d")).toEqual(["updated:<14d"]);
    expect(offered("updated:").length).toBe(4);
  });

  it("says when there is no such value or key, and what was meant", () => {
    expect(suggest("status:reviw", names, tasks).note).toEqual({
      kind: "wrong-value",
      key: "status",
      not: false,
      wrong: { value: "reviw", why: "unknown" },
      use: { key: "status", values: ["review"], not: false },
    });
    expect(suggest("lable:bug", names, tasks).note).toEqual({ kind: "no-key", key: "lable", use: "label:bug" });
    expect(suggest('-lable:docs,"big one"', names, tasks).note).toMatchObject({ use: '-label:docs,"big one"' });
    expect(suggest("label:", names, tasks).note).toBeNull();
  });

  it("searches for a plain word first, then offers what it could be", () => {
    expect(offered("rev")).toEqual(["search", "status:review"]);
    expect(offered("sta")).toEqual(["search", "status:"]);
    expect(offered("-")).toContain("-label:");
    expect(offered('"one')).toEqual(["search"]);
  });
});
