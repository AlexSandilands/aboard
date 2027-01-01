import type { BoardSnapshot, Project, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { buildLanes, type Lane, type LaneCells, PRIORITY_ROW_ID } from "./board.logic";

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
  it("shows every card of a full board once, in its project, its epic's band, its finished epic or the priority lane", () => {
    const inEpic = (id: string) => ({ parent: { id, number: 1, title: id } });
    const tasks = [
      task("second", { position: "a2" }),
      task("first", { position: "a1" }),
      task("epic", { kind: "epic" }),
      task("epic-planned", { ...inEpic("epic"), status: "planned" }),
      task("epic-review", { ...inEpic("epic"), status: "review" }),
      task("empty-epic", { kind: "epic", number: 2 }),
      task("finished", { kind: "epic", status: "done", statusChangedAt: "2026-02-01" }),
      task("finished-child", { ...inEpic("finished"), status: "done" }),
      task("done-before", { status: "done", statusChangedAt: "2026-01-01" }),
      task("done-after", { status: "done", statusChangedAt: "2026-03-01" }),
      task("urgent-p", { priority: true, status: "planned" }),
      task("urgent-q", { priority: true, status: "planned", projectId: "q" }),
      task("urgent-in-epic", { ...inEpic("epic"), priority: true, status: "review" }),
      // Finished, so it goes back to its project.
      task("urgent-done", { priority: true, status: "done", projectId: "q" }),
      task("orphan", { ...inEpic("gone"), projectId: "q" }),
    ];
    const lanes = buildLanes(board(tasks), { ...noFilters, priorityLane: true });

    expect(lanes.map(shown)).toEqual([
      { lane: PRIORITY_ROW_ID, planned: ["urgent-p", "urgent-q"], review: ["urgent-in-epic"] },
      {
        lane: "p",
        backlog: ["first", "second"],
        done: ["done-after", "finished", "done-before"],
        "in finished": ["finished-child"],
        "band epic": { planned: ["epic-planned"], review: ["epic-review"] },
        "band empty-epic": {},
      },
      { lane: "q", backlog: ["orphan"], done: ["urgent-done"] },
    ]);
  });

  it("finds a card by its description under the other filters, without the tasks of an epic found that way", () => {
    const tasks = [
      task("e", { kind: "epic" }),
      task("in-e", { parent: { id: "e", number: 1, title: "e" } }),
      task("described", { labels: ["ui"], position: "a1" }),
      task("titled", { title: "Rate limit", position: "a2" }),
      task("neither"),
    ];
    const filters = {
      ...noFilters,
      search: "limit rate",
      descriptions: new Map(["e", "described"].map((id) => [id, "the rate limit"])),
    };
    expect(buildLanes(board(tasks), filters).map(shown)).toEqual([
      { lane: "p", backlog: ["described", "titled"], "band e": {} },
    ]);
    expect(buildLanes(board(tasks), { ...filters, labels: ["ui"] }).map(shown)).toEqual([
      { lane: "p", backlog: ["described"] },
    ]);
  });
});

/** The ids in each column that has any. */
const columns = (cells: LaneCells) =>
  Object.fromEntries(
    Object.entries(cells)
      .filter(([, tasks]) => tasks.length > 0)
      .map(([status, tasks]) => [status, tasks.map((t) => t.id)]),
  );

/** A lane as the user sees it: its cards, those inside its finished epics, and its bands. */
const shown = ({ project: { id }, cells, epicChildren, bands }: Lane) => ({
  lane: id,
  ...columns(cells),
  ...Object.fromEntries(Object.entries(epicChildren).map(([epic, tasks]) => [`in ${epic}`, tasks.map((t) => t.id)])),
  ...Object.fromEntries(bands.map((band) => [`band ${band.id}`, columns(band.cells)])),
});
