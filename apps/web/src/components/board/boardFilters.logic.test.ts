import { BoardFilterParams, type TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  sailChoice,
  clearedParams,
  EMPTY_FILTERS,
  filterParams,
  isEmptyView,
  matchesTaskOwnFilters,
  readFilters,
  sameFilters,
  sortExclusions,
  taskHas,
} from "./boardFilters.logic";

const task = (overrides: Partial<TaskSummary> = {}) =>
  ({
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
    dueDate: null,
    parent: null,
    progress: { done: 0, total: 0 },
    ...overrides,
  }) as TaskSummary;

const NOW = new Date(2026, 11, 29, 12).getTime();
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();

describe("readFilters / filterParams", () => {
  it("round-trips every filter", () => {
    const params: BoardFilterParams = {
      project: "p1",
      epic: "e1",
      labels: "ui,backend",
      status: "planned,review",
      tier: "light,none",
      sail: "on,default",
      q: "login",
      mistakes: "status:reviw",
      not: "is:blocked,status:done,label:docs",
      updated: "<7d",
      created: ">4w",
      due: "overdue",
      attention: true,
      approval: true,
      pr: true,
      blocked: true,
      priority: true,
      manual: true,
      plan: true,
      inprogress: true,
      archived: true,
    };
    expect(filterParams(readFilters(params), params.project)).toEqual(params);
  });

  it("writes lists in the order of their choices, so the same filters make the same URL", () => {
    const filters = readFilters({ status: "done,backlog", tier: "none,deep", sail: "default,off,on" });
    expect(filters.statuses).toEqual(["backlog", "done"]);
    expect(filters.tiers).toEqual(["deep", "none"]);
    expect(filters.sail).toEqual(["on", "off", "default"]);
  });

  it("drops values it does not know and flags that are not set", () => {
    const filters = readFilters({ status: "review,nonsense", tier: "huge", sail: "maybe", q: "  hi  " });
    expect(filters.statuses).toEqual(["review"]);
    expect(filters.tiers).toEqual([]);
    expect(filters.sail).toEqual([]);
    expect(filters.text).toBe("hi");
    expect(readFilters({})).toEqual(EMPTY_FILTERS);
  });
});

describe("BoardFilterParams", () => {
  it("takes what the router parses a param to: numbers and booleans for text and flags", () => {
    expect(BoardFilterParams.parse({ q: 2024, attention: true, pr: "true" })).toMatchObject({
      q: "2024",
      attention: true,
      pr: true,
    });
  });

  it("ignores a bad value rather than failing the page", () => {
    const parsed = BoardFilterParams.parse({ q: { a: 1 }, attention: "yes", labels: ["a"], status: "done" });
    expect(parsed.q).toBeUndefined();
    expect(parsed.attention).toBeUndefined();
    expect(parsed.labels).toBeUndefined();
    expect(parsed.status).toBe("done");
  });
});

describe("sameFilters / normalizeParams", () => {
  it("ignores order, unknown values and blanks", () => {
    expect(sameFilters({ status: "review,planned" }, { status: "planned,review,zzz" })).toBe(true);
    expect(sameFilters({ status: "review" }, { status: "planned" })).toBe(false);
    expect(sameFilters({ project: "p" }, {})).toBe(false);
    expect(sameFilters({ attention: true }, { attention: true, q: " " })).toBe(true);
  });

  it("takes a search as the same however what looks like a filter is written", () => {
    expect(sameFilters({ q: "label:bug" }, { q: '"label:bug"' })).toBe(true);
    expect(sameFilters({ q: "label:bug" }, { mistakes: "label:bug" })).toBe(false);
  });

  it("compares the project ids as a set, written in any order", () => {
    expect(sameFilters({ project: "b,a" }, { project: "a,b" })).toBe(true);
    expect(sameFilters({ project: "a,a, b" }, { project: "a,b" })).toBe(true);
    expect(sameFilters({ project: "a,b" }, { project: "a" })).toBe(false);
  });
});

describe("isEmptyView / clearedParams", () => {
  it("says whether there is anything to save", () => {
    expect(isEmptyView({})).toBe(true);
    expect(isEmptyView({ status: "nonsense" })).toBe(true);
    expect(isEmptyView({ project: "p" })).toBe(false);
    expect(isEmptyView({ priority: true })).toBe(false);
  });

  it("clears every filter but names no project, so spreading it over a search keeps the scope", () => {
    expect(Object.values(clearedParams()).every((value) => value === undefined)).toBe(true);
    expect(Object.keys(clearedParams())).toContain("status");
    expect(Object.keys(clearedParams())).not.toContain("project");
    expect({ project: "p", status: "done", ...clearedParams() }).toEqual({ project: "p", status: undefined });
  });
});

describe("matchesTaskOwnFilters", () => {
  it("filters by status, any of", () => {
    const filters = readFilters({ status: "review,done" });
    expect(matchesTaskOwnFilters(task({ status: "review" }), filters, NOW)).toBe(true);
    expect(matchesTaskOwnFilters(task({ status: "planned" }), filters, NOW)).toBe(false);
  });

  it("filters by tier, with none for a task that has no tier", () => {
    const filters = readFilters({ tier: "deep,none" });
    expect(matchesTaskOwnFilters(task({ suggestedModel: { tier: "deep", reason: null } }), filters, NOW)).toBe(true);
    expect(matchesTaskOwnFilters(task(), filters, NOW)).toBe(true);
    expect(matchesTaskOwnFilters(task({ suggestedModel: { tier: "light", reason: null } }), filters, NOW)).toBe(false);
  });

  it("filters by Sail flag: on, off or default", () => {
    expect(sailChoice(task({ sail: true }))).toBe("on");
    expect(sailChoice(task({ sail: false }))).toBe("off");
    expect(sailChoice(task())).toBe("default");
    const on = readFilters({ sail: "on" });
    expect(matchesTaskOwnFilters(task({ sail: true }), on, NOW)).toBe(true);
    expect(matchesTaskOwnFilters(task({ sail: false }), on, NOW)).toBe(false);
    expect(matchesTaskOwnFilters(task(), on, NOW)).toBe(false);
  });

  it("filters to blocked and priority tasks, and needs both when both are set", () => {
    const filters = readFilters({ blocked: true, priority: true });
    expect(matchesTaskOwnFilters(task({ blocked: true, priority: true }), filters, NOW)).toBe(true);
    expect(matchesTaskOwnFilters(task({ blocked: true }), filters, NOW)).toBe(false);
    expect(matchesTaskOwnFilters(task({ priority: true }), filters, NOW)).toBe(false);
  });

  it("compares dates with now: a time ago for changes, days ahead for the due date", () => {
    const passes = (params: BoardFilterParams, overrides: Partial<TaskSummary>) =>
      matchesTaskOwnFilters(task(overrides), readFilters(params), NOW);
    expect(passes({ updated: "<24h" }, { updatedAt: ago(5) })).toBe(true);
    expect(passes({ updated: "<24h" }, { updatedAt: ago(30) })).toBe(false);
    expect(passes({ updated: ">1w" }, { updatedAt: ago(30) })).toBe(false);
    expect(passes({ created: ">1w" }, { createdAt: ago(200) })).toBe(true);
    expect(passes({ due: "overdue" }, { dueDate: "2026-12-28" })).toBe(true);
    expect(passes({ due: "overdue" }, { dueDate: "2026-12-29" })).toBe(false);
    expect(passes({ due: "overdue" }, { dueDate: "2026-12-28", status: "done" })).toBe(false);
    expect(passes({ due: "<7d" }, { dueDate: "2027-01-05" })).toBe(true);
    expect(passes({ due: "<7d" }, { dueDate: "2027-01-06" })).toBe(false);
    expect(passes({ due: ">7d" }, { dueDate: "2027-01-06" })).toBe(true);
    expect(passes({ due: "<7d" }, { dueDate: "2026-12-28" })).toBe(false);
    expect(passes({ due: "<7d" }, {})).toBe(false);
  });

  it("leaves out what is excluded, each on its own", () => {
    const filters = readFilters({ not: "label:docs,status:done,is:blocked" });
    expect(matchesTaskOwnFilters(task({ labels: ["ui"] }), filters, NOW)).toBe(true);
    expect(matchesTaskOwnFilters(task({ labels: ["ui", "docs"] }), filters, NOW)).toBe(false);
    expect(matchesTaskOwnFilters(task({ status: "done" }), filters, NOW)).toBe(false);
    expect(matchesTaskOwnFilters(task({ blocked: true }), filters, NOW)).toBe(false);
  });
});

describe("exclusions", () => {
  it("drops what can't be left out and writes the rest in one order", () => {
    const { excluded } = readFilters({ not: "label:ui,status:done,nope:x,is:archived,status:lost,label:api,label:ui" });
    expect(excluded.map(({ key, value }) => `${key}:${value}`)).toEqual(["status:done", "label:api", "label:ui"]);
    expect(sameFilters({ not: "label:b,label:a" }, { not: "label:a,label:b" })).toBe(true);
    expect(sortExclusions([])).toEqual([]);
  });

  it("knows an epic's tasks and the epic itself", () => {
    const epic = { key: "epic", value: "e" } as const;
    expect(taskHas(task({ id: "e" }), epic, NOW)).toBe(true);
    expect(taskHas(task({ parent: { id: "e" } as TaskSummary["parent"] }), epic, NOW)).toBe(true);
    expect(taskHas(task({ id: "t" }), epic, NOW)).toBe(false);
  });
});
