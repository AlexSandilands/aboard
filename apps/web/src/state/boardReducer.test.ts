import type { BoardSnapshot, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  applyBoardEvent,
  cellTasks,
  eventMovesCards,
  optimisticMove,
  shareBoard,
  shareBoardData,
} from "./boardReducer";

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
  it("upserts and removes archived tasks", () => {
    const b = board([task("a", "backlog", "a0")]);
    const updated = applyBoardEvent(b, { type: "task.upserted", task: task("a", "planned", "a0") });
    expect(updated.tasks[0]?.status).toBe("planned");
    const archived = applyBoardEvent(b, {
      type: "task.upserted",
      task: { ...task("a", "backlog", "a0"), archivedAt: "x" },
    });
    expect(archived.tasks).toHaveLength(0);
  });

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

describe("applyBoardEvent project archiving", () => {
  it("drops an archived project's tasks with its lane", () => {
    const project = {
      id: "p",
      title: "P",
      workspaceRoot: null,
      workspaceKey: null,
      repository: null,
      icon: null,
      t3ProjectId: null,
      reviewSkill: null,
      reviewModel: null,
      planSkill: null,
      position: "a0",
      collapsed: false,
      archivedAt: null,
      createdAt: "",
      updatedAt: "",
    };
    const other = { ...task("o", "backlog", "a0"), projectId: "q" };
    const b = { ...board([task("a", "backlog", "a0"), other]), projects: [project] };
    const archived = applyBoardEvent(b, { type: "project.upserted", project: { ...project, archivedAt: "x" } });
    expect(archived.projects).toEqual([]);
    expect(archived.tasks.map((t) => t.id)).toEqual(["o"]);
  });
});

describe("optimisticMove", () => {
  const b = board([task("a", "planned", "a0"), task("b", "planned", "a1"), task("c", "backlog", "a0")]);
  const order = (s: BoardSnapshot) => cellTasks(s.tasks, "p", "planned").map((t) => t.id);

  it("places after a target", () => {
    expect(order(optimisticMove(b, "c", { status: "planned", afterId: "a" }))).toEqual(["a", "c", "b"]);
  });
  it("places before a target", () => {
    expect(order(optimisticMove(b, "c", { status: "planned", beforeId: "a" }))).toEqual(["c", "a", "b"]);
  });
  it("prefers beforeId when both neighbours are given, like the server", () => {
    expect(order(optimisticMove(b, "c", { status: "planned", beforeId: "a", afterId: "b" }))).toEqual(["c", "a", "b"]);
  });
  it("appends by default", () => {
    expect(order(optimisticMove(b, "c", { status: "planned" }))).toEqual(["a", "b", "c"]);
  });
  it("clears a closed task's resolution when it leaves Done, but not on a reorder", () => {
    const closed: TaskSummary = {
      ...task("d", "done", "a0"),
      resolution: "duplicate",
      resolvedBy: { id: "a", number: 1, title: "a" },
    };
    const withClosed = board([closed, task("e", "done", "a1")]);
    const reordered = optimisticMove(withClosed, "d", { status: "done", afterId: "e" });
    expect(reordered.tasks.find((t) => t.id === "d")).toMatchObject({ resolution: "duplicate" });
    const reopened = optimisticMove(withClosed, "d", { status: "backlog" });
    expect(reopened.tasks.find((t) => t.id === "d")).toMatchObject({ resolution: null, resolvedBy: null });
  });
  it("stamps statusChangedAt on a status change so the card tops Done", () => {
    const moved = optimisticMove(b, "c", { status: "done" }).tasks.find((t) => t.id === "c");
    expect(moved?.statusChangedAt).not.toBe(task("c", "backlog", "a0").statusChangedAt);
    const reordered = optimisticMove(b, "b", { status: "planned", beforeId: "a" }).tasks.find((t) => t.id === "b");
    expect(reordered?.statusChangedAt).toBe(task("b", "planned", "a1").statusChangedAt);
  });
  it("stamps updatedAt on every move, as the server does, so Recently updated puts the card where it stays", () => {
    const was = task("c", "backlog", "a0").updatedAt;
    const moved = optimisticMove(b, "c", { status: "planned" }).tasks.find((t) => t.id === "c");
    expect(moved?.updatedAt).not.toBe(was);
    expect(moved?.updatedAt).toBe(moved?.statusChangedAt);
    const reordered = optimisticMove(b, "b", { status: "planned", beforeId: "a" }).tasks.find((t) => t.id === "b");
    expect(reordered?.updatedAt).not.toBe(task("b", "planned", "a1").updatedAt);
  });
});

describe("eventMovesCards", () => {
  const b = board([task("a", "backlog", "a0")]);
  const upsert = (t: TaskSummary) => eventMovesCards(b, { type: "task.upserted", task: t });

  it("is true for a task that is new, moved, retitled, relabelled, prioritised or archived", () => {
    const a = task("a", "backlog", "a0");
    expect(upsert(task("new", "backlog", "a1"))).toBe(true);
    expect(upsert({ ...a, status: "planned" })).toBe(true);
    expect(upsert({ ...a, position: "a1" })).toBe(true);
    expect(upsert({ ...a, title: "A longer title" })).toBe(true);
    expect(upsert({ ...a, labels: ["ui"] })).toBe(true);
    expect(upsert({ ...a, priority: true })).toBe(true);
    expect(upsert({ ...a, archivedAt: "x" })).toBe(true);
  });

  it("is false for an edit that changes nothing a card shows, or an archived task that was never shown", () => {
    expect(upsert({ ...task("a", "backlog", "a0"), updatedAt: "later", progress: { done: 1, total: 2 } })).toBe(false);
    expect(upsert({ ...task("new", "backlog", "a1"), archivedAt: "x" })).toBe(false);
    expect(eventMovesCards(b, { type: "labels.colors_changed", labelColors: {} })).toBe(false);
  });

  it("is true for deletions and project changes", () => {
    expect(eventMovesCards(b, { type: "task.deleted", taskId: "a" })).toBe(true);
    expect(eventMovesCards(b, { type: "project.deleted", projectId: "p" })).toBe(true);
  });
});

describe("objects kept between changes", () => {
  const b = { ...board([task("a", "backlog", "a0"), task("b", "planned", "a0"), task("c", "done", "a0")]) };
  const copy = (value: BoardSnapshot) => JSON.parse(JSON.stringify(value)) as BoardSnapshot;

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

  it("keeps the whole board when a read says the same", () => {
    expect(shareBoard(b, copy(b))).toBe(b);
  });

  it("matches tasks by id when one came, went or moved in the list", () => {
    const [first, second, third] = copy(b).tasks;
    const shared = shareBoard(b, { ...copy(b), tasks: [task("new", "backlog", "a1"), third!, second!] });
    expect(shared.tasks.map((t) => t.id)).toEqual(["new", "c", "b"]);
    expect(shared.tasks[1]).toBe(b.tasks[2]);
    expect(shared.tasks[2]).toBe(b.tasks[1]);
    expect(shareBoard(b, { ...copy(b), tasks: [first!, second!] }).tasks[0]).toBe(b.tasks[0]);
  });

  it("compares what a select made of the board as it is", () => {
    expect(shareBoardData([task("a", "backlog", "a0")], [])).toEqual([]);
    const picked = [b.tasks[0]];
    expect(shareBoardData(picked, copy(b).tasks.slice(0, 1))).toBe(picked);
    expect(shareBoardData(b, copy(b))).toBe(b);
  });

  it("takes the first board as it is", () => {
    expect(shareBoard(undefined, b)).toBe(b);
  });
});
