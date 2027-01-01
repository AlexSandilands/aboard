import type { BoardSnapshot, Project, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { buildLanes, PRIORITY_ROW_ID, rowIndex } from "./board.logic";

function project(id: string): Project {
  return {
    id,
    title: id,
    workspaceRoot: null,
    workspaceKey: null,
    repository: null,
    icon: null,
    t3ProjectId: null,
    reviewSkill: null,
    reviewModel: null,
    planSkill: null,
    position: id,
    collapsed: false,
    archivedAt: null,
    createdAt: "",
    updatedAt: "",
  };
}

function task(id: string, overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    number: 1,
    projectId: "p",
    kind: "task",
    parent: null,
    rollup: null,
    title: id,
    status: "backlog",
    position: "a0",
    archivedAt: null,
    createdBy: "user",
    createdAt: "",
    updatedAt: "",
    statusChangedAt: "",
    labels: [],
    blockedBy: [],
    blocks: [],
    blocked: false,
    resolution: null,
    resolvedBy: null,
    progress: { done: 0, total: 0 },
    stepStatuses: [],
    currentStep: null,
    links: [],
    attention: [],
    dismissedAttention: [],
    attentionRequest: null,
    lastNote: null,
    autoReview: null,
    reviewModel: null,
    sail: null,
    autoMerge: null,
    priority: false,
    manual: false,
    dueDate: null,
    delivery: null,
    integrationBranch: null,
    integrationMerge: null,
    review: null,
    suggestedModel: null,
    import: null,
    movedTo: null,
    ...overrides,
  };
}

function board(tasks: TaskSummary[], projects = [project("p"), project("q")]): BoardSnapshot {
  return {
    projects,
    generalProjectId: null,
    tasks,
    labelColors: {},
    integrations: {
      t3: { detected: false, origin: null, environmentId: null, label: null, liveStatus: "off", error: null },
    },
    sail: { paused: false, active: [] },
  };
}

const noFilters = { projectIds: [], search: "", attentionOnly: false, hasPrOnly: false, labels: [] };

describe("buildLanes", () => {
  it("groups tasks by project and status, ordering by position and Done by recency", () => {
    const lanes = buildLanes(
      board([
        task("b", { position: "a2" }),
        task("a", { position: "a1" }),
        task("old", { status: "done", statusChangedAt: "2026-01-01" }),
        task("new", { status: "done", statusChangedAt: "2026-02-01" }),
        task("other", { projectId: "q" }),
      ]),
      noFilters,
    );
    expect(lanes.map((l) => l.project.id)).toEqual(["p", "q"]);
    expect(lanes[0]!.cells.backlog.map((t) => t.id)).toEqual(["a", "b"]);
    expect(lanes[0]!.cells.done.map((t) => t.id)).toEqual(["new", "old"]);
    expect(lanes[1]!.cells.backlog.map((t) => t.id)).toEqual(["other"]);
  });
});

describe("epic bands", () => {
  const epic = (id: string, overrides: Partial<TaskSummary> = {}) => task(id, { kind: "epic", ...overrides });
  const child = (id: string, epicId: string, overrides: Partial<TaskSummary> = {}) =>
    task(id, { parent: { id: epicId, number: 1, title: epicId }, ...overrides });
  const ids = (cells: ReadonlyArray<TaskSummary>) => cells.map((t) => t.id);

  it("puts an epic's children in its band, spanning their first to last column", () => {
    const [lane] = buildLanes(
      board([
        epic("e"),
        child("a", "e", { status: "planned" }),
        child("b", "e", { status: "review" }),
        task("loose", { status: "planned" }),
      ]),
      { ...noFilters, projectIds: ["p"] },
    );
    expect(lane!.bands).toHaveLength(1);
    const band = lane!.bands[0]!;
    expect(band).toMatchObject({ id: "e", start: 1, end: 3 });
    expect(ids(band.cells.planned)).toEqual(["a"]);
    expect(ids(band.cells.review)).toEqual(["b"]);
    // Epics aren't cards, and children aren't loose.
    expect(ids(lane!.cells.planned)).toEqual(["loose"]);
    expect(ids(lane!.cells.backlog)).toEqual([]);
  });

  describe("a finished epic", () => {
    const doneEpic = (id: string, statusChangedAt: string, overrides: Partial<TaskSummary> = {}) =>
      epic(id, { status: "done", statusChangedAt, ...overrides });
    const doneChild = (id: string, epicId: string, overrides: Partial<TaskSummary> = {}) =>
      child(id, epicId, { status: "done", ...overrides });

    it("is one card in Done instead of a band, ordered with the other Done cards by when it finished", () => {
      const [lane] = buildLanes(
        board([
          doneEpic("e", "2026-02-01"),
          doneChild("a", "e"),
          doneChild("b", "e"),
          task("older", { status: "done", statusChangedAt: "2026-01-01" }),
          task("newer", { status: "done", statusChangedAt: "2026-03-01" }),
          epic("open"),
          child("c", "open", { status: "planned" }),
        ]),
        { ...noFilters, projectIds: ["p"] },
      );
      expect(lane!.bands.map((b) => b.id)).toEqual(["open"]);
      expect(ids(lane!.cells.done)).toEqual(["newer", "e", "older"]);
    });
  });
});

describe("buildLanes: the priority lane", () => {
  const withLane = { ...noFilters, priorityLane: true };
  const tasks = [
    task("a", { projectId: "p", priority: true, status: "planned" }),
    task("b", { projectId: "q", priority: true, status: "planned", position: "a0" }),
    task("c", { projectId: "p", status: "planned" }),
    task("d", { projectId: "p", priority: true, status: "backlog", archivedAt: "2026-01-01T00:00:00.000Z" }),
  ];

  it("gathers priority tasks from every project in a lane before the projects, which no longer hold them", () => {
    const lanes = buildLanes(board(tasks), withLane);
    expect(lanes.map((l) => l.project.id)).toEqual([PRIORITY_ROW_ID, "p", "q"]);
    expect(lanes[0]!.priority).toBe(true);
    expect(lanes[0]!.cells.planned.map((t) => t.id)).toEqual(["a", "b"]);
    expect(lanes[1]!.cells.planned.map((t) => t.id)).toEqual(["c"]);
    expect(lanes[2]!.cells.planned).toEqual([]);
    expect(rowIndex(lanes).get("b")).toBe(PRIORITY_ROW_ID);
  });
});

describe("buildLanes: descriptions", () => {
  it("shows what the server found, under the same filters, and not an epic's tasks for its own description", () => {
    const parent = { id: "e", number: 1, title: "e" };
    const tasks = [
      task("e", { kind: "epic" }),
      task("a", { parent }),
      task("b", { labels: ["ui"] }),
      task("c"),
      task("d", { title: "Rate limit" }),
    ];
    const descriptions = new Map(["e", "b", "c"].map((id) => [id, "the rate limit"]));
    const [lane] = buildLanes(board(tasks), { ...noFilters, search: "limit rate", descriptions });
    expect(lane!.bands.map((band) => [band.id, band.cells.backlog])).toEqual([["e", []]]);
    expect(lane!.cells.backlog.map((t) => t.id).sort()).toEqual(["b", "c", "d"]);
    const [ui] = buildLanes(board(tasks), { ...noFilters, search: "limit rate", descriptions, labels: ["ui"] });
    expect(ui!.cells.backlog.map((t) => t.id)).toEqual(["b"]);
  });
});
