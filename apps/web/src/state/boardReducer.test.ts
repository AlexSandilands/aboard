import type { BoardSnapshot, Project, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { applyBoardEvent, shareBoard } from "./boardReducer";

function task(id: string, status: TaskSummary["status"], position: string): TaskSummary {
  return {
    id,
    number: 1,
    projectId: "p",
    kind: "task",
    parent: null,
    rollup: null,
    title: id,
    status,
    position,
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
  };
}

const board = (tasks: TaskSummary[]): BoardSnapshot => ({
  projects: [],
  generalProjectId: null,
  tasks,
  labelColors: {},
  integrations: {
    t3: { detected: false, origin: null, environmentId: null, label: null, liveStatus: "off", error: null },
  },
  sail: { paused: false, active: [] },
});

describe("applyBoardEvent", () => {
  it("takes a task that an import turned into an epic, with the tasks it gained", () => {
    const b = board([task("a", "backlog", "a0")]);
    const epic = { ...task("a", "backlog", "a0"), kind: "epic" as const };
    const child = { ...task("c", "backlog", "a1"), parent: { id: "a", number: 1, title: "a" } };
    const next = applyBoardEvent(applyBoardEvent(b, { type: "task.upserted", task: epic }), {
      type: "task.upserted",
      task: child,
    });
    expect(next.tasks.map((t) => [t.id, t.kind, t.parent?.id ?? null])).toEqual([
      ["a", "epic", null],
      ["c", "task", "a"],
    ]);
  });

  it("drops a deleted task and leaves the rest alone", () => {
    const b = board([task("a", "backlog", "a0"), task("b", "done", "a0")]);
    const deleted = applyBoardEvent(b, { type: "task.deleted", taskId: "a" });
    expect(deleted.tasks.map((t) => t.id)).toEqual(["b"]);
    // Another client may already have dropped it (e.g. archived, so never on the board).
    expect(applyBoardEvent(deleted, { type: "task.deleted", taskId: "a" }).tasks.map((t) => t.id)).toEqual(["b"]);
  });
});

describe("what leaves the board", () => {
  const project = (id: string, archivedAt: string | null = null) => ({ id, position: id, archivedAt }) as Project;
  const b = {
    ...board([task("a", "backlog", "a0"), { ...task("b", "done", "a0"), projectId: "q" }]),
    projects: [project("p"), project("q")],
  };
  const left = ({ projects, tasks }: BoardSnapshot) => [projects.map((p) => p.id), tasks.map((t) => t.id)];

  it("is an archived task alone, and a project that was archived or deleted with its tasks", () => {
    const archived = { ...task("a", "backlog", "a0"), archivedAt: "now" };
    expect(left(applyBoardEvent(b, { type: "task.upserted", task: archived }))).toEqual([["p", "q"], ["b"]]);
    const gone = [["q"], ["b"]];
    expect(left(applyBoardEvent(b, { type: "project.upserted", project: project("p", "now") }))).toEqual(gone);
    expect(left(applyBoardEvent(b, { type: "project.deleted", projectId: "p" }))).toEqual(gone);
  });
});

describe("objects kept between changes", () => {
  const b = { ...board([task("a", "backlog", "a0"), task("b", "planned", "a0"), task("c", "done", "a0")]) };

  it("changes only the task an event names, in its place", () => {
    const next = applyBoardEvent(b, { type: "task.upserted", task: { ...task("a", "backlog", "a0"), title: "New" } });
    const shared = shareBoard(b, next);
    expect(shared.tasks.map((t) => t.id)).toEqual(["a", "b", "c"]);
    expect(shared.tasks[0]).not.toBe(b.tasks[0]);
    expect(shared.tasks[1]).toBe(b.tasks[1]);
    expect(shared.tasks[2]).toBe(b.tasks[2]);
    expect(shared.projects).toBe(b.projects);
    expect(shared.sail).toBe(b.sail);
  });
});
