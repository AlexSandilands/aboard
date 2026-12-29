import type { AttentionReason, BoardFilterParams, BoardSnapshot, Project, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  attentionDetail,
  attentionItems,
  attentionLabel,
  buildLanes,
  columnCounts,
  COLUMN_PREVIEW_COUNT,
  findRow,
  isInPriorityLane,
  laneHasCollapsibleCell,
  matchesTaskSearch,
  openTaskCounts,
  PRIORITY_ROW_ID,
  reuseUnchangedLanes,
  rowIndex,
  screenshotsLabel,
  visibleCellTasks,
} from "./board.logic";
import { EMPTY_FILTERS, readFilters, type TaskOwnFilters } from "./boardFilters.logic";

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

describe("matchesTaskSearch", () => {
  const jira = task("t", {
    number: 42,
    title: "Fix login redirect",
    links: [
      {
        id: "l",
        taskId: "t",
        url: "",
        label: null,
        syncedAt: null,
        createdAt: "",
        kind: "ticket",
        ref: { system: "jira", key: "ABC-123" },
      },
    ],
  });

  it("matches title, number and ticket key", () => {
    expect(matchesTaskSearch(jira, "login")).toBe(true);
    expect(matchesTaskSearch(jira, "#42")).toBe(true);
    expect(matchesTaskSearch(jira, "4")).toBe(true);
    expect(matchesTaskSearch(jira, "abc-1")).toBe(true);
    expect(matchesTaskSearch(jira, "#43")).toBe(false);
    expect(matchesTaskSearch(jira, "logout")).toBe(false);
    expect(matchesTaskSearch(jira, "  ")).toBe(true);
  });

  it("needs every word, anywhere, and a quoted phrase as it is", () => {
    expect(matchesTaskSearch(jira, "redirect fix 42")).toBe(true);
    expect(matchesTaskSearch(jira, "redirect logout")).toBe(false);
    expect(matchesTaskSearch(jira, '"login redirect"')).toBe(true);
    expect(matchesTaskSearch(jira, '"redirect login"')).toBe(false);
  });

  it("matches labels", () => {
    expect(matchesTaskSearch(task("t", { labels: ["backend"] }), "back")).toBe(true);
  });
});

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

  it("scopes to a subset of the projects, lanes and epic bands included", () => {
    const projects = [project("p"), project("q"), project("r")];
    const tasks = [
      task("a"),
      task("b", { projectId: "q" }),
      task("c", { projectId: "r" }),
      task("e", { projectId: "r", kind: "epic" }),
    ];
    const ids = (projectIds: string[]) =>
      buildLanes(board(tasks, projects), { ...noFilters, projectIds }).map((l) => l.project.id);
    expect(ids(["p", "r"])).toEqual(["p", "r"]);
    expect(ids(["r", "p"])).toEqual(["p", "r"]);
    expect(ids(["gone", "q"])).toEqual(["q"]);
    expect(ids(["gone"])).toEqual(["p", "q", "r"]);
    const [, lane] = buildLanes(board(tasks, projects), { ...noFilters, projectIds: ["p", "r"] });
    expect(lane!.bands.map((band) => band.id)).toEqual(["e"]);
  });

  it("keeps tasks with any of the selected labels and drops lanes without one", () => {
    const ui = task("ui", { position: "a1", labels: ["ui"] });
    const server = task("server", { position: "a2", labels: ["server", "bug"] });
    const lanes = buildLanes(board([ui, server, task("plain"), task("docs", { projectId: "q", labels: ["docs"] })]), {
      ...noFilters,
      labels: ["ui", "bug"],
    });
    expect(lanes.map((l) => l.project.id)).toEqual(["p"]);
    expect(lanes[0]!.cells.backlog.map((t) => t.id)).toEqual(["ui", "server"]);
  });

  it("filters to tasks needing attention", () => {
    const flagged = task("flagged", {
      attention: [{ kind: "blocked_step", severity: "warning", message: "Blocked", key: "steps", fingerprint: "s" }],
    });
    const lanes = buildLanes(board([flagged, task("calm")]), { ...noFilters, attentionOnly: true });
    expect(lanes).toHaveLength(1);
    expect(lanes[0]!.cells.backlog).toEqual([flagged]);
  });

  it("filters to tasks with a PR link", () => {
    const withPr = task("pr", {
      links: [
        {
          id: "l",
          taskId: "pr",
          url: "",
          label: null,
          syncedAt: null,
          createdAt: "",
          kind: "pr",
          ref: null,
          snapshot: null,
        },
      ],
    });
    const lanes = buildLanes(board([withPr, task("none"), task("q-none", { projectId: "q" })]), {
      ...noFilters,
      hasPrOnly: true,
    });
    expect(lanes.map((l) => l.project.id)).toEqual(["p"]);
    expect(lanes[0]!.cells.backlog).toEqual([withPr]);
  });

  it("merges archived tasks into their lanes, preferring the snapshot copy", () => {
    const live = task("live");
    const archived = task("old", { archivedAt: "2026-01-01", position: "a1" });
    const stale = { ...live, archivedAt: "2026-01-01" };
    const lanes = buildLanes(board([live]), noFilters, [archived, stale]);
    expect(lanes[0]!.cells.backlog).toEqual([live, archived]);
  });
});

describe("reuseUnchangedLanes", () => {
  it("keeps identities for untouched lanes and cells", () => {
    const a = task("a");
    const b = task("b", { projectId: "q" });
    const projects = [project("p"), project("q")];
    const first = buildLanes(board([a, b], projects), noFilters);
    const changedB = { ...b, title: "changed" };
    const second = reuseUnchangedLanes(first, buildLanes(board([a, changedB], projects), noFilters));
    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);
    expect(second[1]!.cells.planned).toBe(first[1]!.cells.planned);
    expect(second[1]!.cells.backlog).toEqual([changedB]);
  });
});

describe("attentionLabel", () => {
  it("names a failed session as its provider does, and other reasons by kind", () => {
    expect(attentionLabel({ kind: "session_failed", message: "Thread failed" })).toBe("Thread failed");
    expect(attentionLabel({ kind: "pr_checks_failing", message: "#7 checks failing" })).toBe("Checks failing");
  });
});

describe("attentionItems", () => {
  const reason = (kind: AttentionReason["kind"], key: string = kind): AttentionReason => ({
    kind,
    severity: kind.endsWith("failed") ? "error" : "warning",
    message: "",
    key,
    fingerprint: "",
  });
  const conflict = reason("pr_conflict");
  const linkId = (taskId: string, threadId: string) => `${taskId}-${threadId}`;
  /** The reason a task's link to a thread raises. */
  const input = (taskId: string, threadId: string) => reason("session_needs_input", `link:${linkId(taskId, threadId)}`);
  const failed = (taskId: string, threadId: string) => reason("session_failed", `link:${linkId(taskId, threadId)}`);
  const threadLink = (
    taskId: string,
    threadId: string,
    status: "input" | "failed" = "input",
  ): TaskSummary["links"][number] => ({
    id: linkId(taskId, threadId),
    taskId,
    kind: "t3_thread",
    url: "",
    label: null,
    syncedAt: null,
    createdAt: "",
    ref: { environmentId: "env", threadId },
    snapshot: { title: `Thread ${threadId}`, status },
  });
  const waiting = (id: string, threadId: string, overrides: Partial<TaskSummary> = {}) =>
    task(id, { attention: [input(id, threadId)], links: [threadLink(id, threadId)], ...overrides });

  it("makes one item of tasks sharing a waiting thread", () => {
    const items = attentionItems([waiting("a", "t1"), waiting("b", "t1"), waiting("c", "t1")]);
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ type: "thread", key: "env:t1", title: "Thread t1" });
    expect(item!.type === "thread" && item!.tasks.map((t) => t.id)).toEqual(["a", "b", "c"]);
  });

  it("keeps a lone task as a task row", () => {
    const items = attentionItems([waiting("a", "t1"), waiting("b", "t2")]);
    expect(items.map((i) => i.type)).toEqual(["task", "task"]);
  });

  it("groups a failed thread as an error", () => {
    const failedTask = (id: string) =>
      task(id, { attention: [failed(id, "t1")], links: [threadLink(id, "t1", "failed")] });
    const [item] = attentionItems([failedTask("a"), failedTask("b")]);
    expect(item).toMatchObject({ type: "thread", severity: "error" });
  });

  it("keeps a row for a grouped task's other reason, without the thread reason", () => {
    const items = attentionItems([waiting("a", "t1"), waiting("b", "t1", { attention: [input("b", "t1"), conflict] })]);
    expect(items.map((i) => i.type).sort()).toEqual(["task", "thread"]);
    const row = items.find((i) => i.type === "task");
    expect(row?.type === "task" && row.reasons).toEqual([conflict]);
  });

  it("keeps a lone thread's reason on the task when its other thread is grouped", () => {
    const both = task("a", {
      attention: [input("a", "shared"), failed("a", "lone")],
      links: [threadLink("a", "shared"), threadLink("a", "lone", "failed")],
    });
    const items = attentionItems([both, waiting("b", "shared")]);
    const thread = items.find((i) => i.type === "thread");
    expect(thread).toMatchObject({ severity: "warning", reason: { kind: "session_needs_input" } });
    const row = items.find((i) => i.type === "task");
    expect(row?.type === "task" && row.reasons).toEqual([failed("a", "lone")]);
  });

  it("leaves out a task whose flag for the shared thread was dismissed", () => {
    // The link still says the thread waits, but the user dismissed that on b: only a and c are grouped.
    const dismissed = task("b", { attention: [], links: [threadLink("b", "t1")] });
    const [item, ...rest] = attentionItems([waiting("a", "t1"), dismissed, waiting("c", "t1")]);
    expect(rest).toEqual([]);
    expect(item!.type === "thread" && item!.tasks.map((t) => t.id)).toEqual(["a", "c"]);
    // With one task left the thread is no group, and the dismissed task has no row.
    expect(attentionItems([waiting("a", "t1"), dismissed]).map((i) => i.key)).toEqual(["a"]);
  });

  it("ranks a thread by its most recent member and errors first", () => {
    const err = task("err", {
      updatedAt: "2026-01-01",
      attention: [reason("review_failed")],
    });
    const items = attentionItems([
      waiting("a", "t1", { updatedAt: "2026-02-01" }),
      waiting("b", "t1", { updatedAt: "2026-04-01" }),
      task("c", { updatedAt: "2026-03-01", attention: [conflict] }),
      err,
    ]);
    expect(items.map((i) => i.key)).toEqual(["err", "env:t1", "c"]);
  });
});

describe("visibleCellTasks", () => {
  const tasks = Array.from({ length: COLUMN_PREVIEW_COUNT + 3 }, (_, i) => task(`t${i}`));
  const ids = (list: ReadonlyArray<TaskSummary>) => list.map((t) => t.id);

  it("shows every card when the column is expanded", () => {
    expect(visibleCellTasks(tasks, false, [])).toEqual({ visible: tasks, hiddenCount: 0 });
  });

  it("shows every card when a collapsed cell is within the preview", () => {
    const few = tasks.slice(0, COLUMN_PREVIEW_COUNT);
    expect(visibleCellTasks(few, true, [])).toEqual({ visible: few, hiddenCount: 0 });
  });

  it("truncates a collapsed cell to the preview", () => {
    const result = visibleCellTasks(tasks, true, [null]);
    expect(ids(result.visible)).toEqual(ids(tasks.slice(0, COLUMN_PREVIEW_COUNT)));
    expect(result.hiddenCount).toBe(3);
  });

  it("keeps several cards visible in cell order", () => {
    const dragged = tasks[COLUMN_PREVIEW_COUNT]!;
    const selected = tasks[COLUMN_PREVIEW_COUNT + 2]!;
    const result = visibleCellTasks(tasks, true, [selected.id, dragged.id]);
    expect(ids(result.visible).slice(COLUMN_PREVIEW_COUNT)).toEqual([dragged.id, selected.id]);
    expect(result.hiddenCount).toBe(1);
  });

  it("does not duplicate a selected card already in the preview", () => {
    const result = visibleCellTasks(tasks, true, [tasks[0]!.id]);
    expect(result.visible).toHaveLength(COLUMN_PREVIEW_COUNT);
    expect(result.hiddenCount).toBe(3);
  });
});

describe("laneHasCollapsibleCell", () => {
  const empty = { backlog: [], planned: [], in_progress: [], review: [], done: [] };
  const many = Array.from({ length: COLUMN_PREVIEW_COUNT + 1 }, (_, i) => task(`t${i}`));

  it("is true when any cell has more cards than the preview", () => {
    expect(laneHasCollapsibleCell({ ...empty, review: many })).toBe(true);
  });

  it("is false when every cell fits in the preview", () => {
    expect(laneHasCollapsibleCell({ ...empty, done: many.slice(0, COLUMN_PREVIEW_COUNT) })).toBe(false);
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

  it("shows an empty epic in Backlog and stacks bands oldest epic first, whatever their column positions", () => {
    const late = epic("late", { number: 9, position: "a1" });
    const [lane] = buildLanes(board([late, epic("early", { number: 2, position: "a2" })]), {
      ...noFilters,
      projectIds: ["p"],
    });
    expect(lane!.bands.map((b) => [b.id, b.start, b.end])).toEqual([
      ["early", 0, 0],
      ["late", 0, 0],
    ]);
  });

  it("leaves children loose when their epic isn't on the board", () => {
    const [lane] = buildLanes(board([child("a", "gone")]), { ...noFilters, projectIds: ["p"] });
    expect(lane!.bands).toEqual([]);
    expect(ids(lane!.cells.backlog)).toEqual(["a"]);
  });

  it("keeps matching children when filtering, and all of them when the epic matches", () => {
    const tasks = [
      epic("e", { title: "Checkout" }),
      child("a", "e", { title: "Address" }),
      child("b", "e", { title: "Payment" }),
    ];
    const [byChild] = buildLanes(board(tasks), { ...noFilters, search: "pay" });
    expect(ids(byChild!.bands[0]!.cells.backlog)).toEqual(["b"]);
    const [byEpic] = buildLanes(board(tasks), { ...noFilters, search: "checkout" });
    expect(ids(byEpic!.bands[0]!.cells.backlog).sort()).toEqual(["a", "b"]);
    expect(buildLanes(board(tasks), { ...noFilters, search: "nothing" })).toEqual([]);
  });

  it("filters to one epic with ?epic=, ignoring unknown ids", () => {
    const tasks = [epic("e"), epic("f"), child("a", "e"), child("b", "f"), task("loose")];
    const lanes = buildLanes(board(tasks), { ...noFilters, epicId: "e" });
    expect(lanes).toHaveLength(1);
    expect(lanes[0]!.bands.map((b) => b.id)).toEqual(["e"]);
    expect(ids(lanes[0]!.cells.backlog)).toEqual([]);
    expect(buildLanes(board(tasks), { ...noFilters, epicId: "nope", projectIds: ["p"] })[0]!.bands).toHaveLength(2);
  });

  it("indexes rows and counts band cards in their columns, but not epics as open tasks", () => {
    const tasks = [epic("e"), child("a", "e"), task("loose")];
    const lanes = buildLanes(board(tasks), { ...noFilters, projectIds: ["p"] });
    expect(rowIndex(lanes)).toEqual(
      new Map([
        ["a", "e"],
        ["loose", "p"],
      ]),
    );
    expect(findRow(lanes, "e")?.projectId).toBe("p");
    expect(columnCounts(lanes).backlog).toBe(2);
    expect(openTaskCounts(tasks).get("p")).toBe(2);
  });

  it("reuses an unchanged band across rebuilds", () => {
    const snapshot = board([epic("e"), child("a", "e"), task("loose")]);
    const first = buildLanes(snapshot, noFilters);
    const changed = { ...snapshot, tasks: [...snapshot.tasks.slice(0, 2), task("loose", { title: "renamed" })] };
    const second = reuseUnchangedLanes(first, buildLanes(changed, noFilters));
    expect(second[0]!.bands[0]).toBe(first[0]!.bands[0]);
    expect(second[0]!.cells).not.toBe(first[0]!.cells);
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

    it("groups its tasks under the card and doesn't repeat them loose", () => {
      const [lane] = buildLanes(board([doneEpic("e", "2026-02-01"), doneChild("a", "e"), doneChild("b", "e")]), {
        ...noFilters,
        projectIds: ["p"],
      });
      expect(Object.keys(lane!.epicChildren)).toEqual(["e"]);
      expect(ids(lane!.epicChildren.e!).sort()).toEqual(["a", "b"]);
      expect(ids(lane!.cells.done)).toEqual(["e"]);
      expect(columnCounts([lane!]).done).toBe(1);
      expect(rowIndex([lane!]).has("a")).toBe(false);
    });

    it("brings the band back when a task leaves Done", () => {
      const tasks = [doneEpic("e", "2026-02-01"), doneChild("a", "e"), doneChild("b", "e")];
      const reopened = tasks.map((t) => (t.id === "b" ? { ...t, status: "review" as const } : t));
      reopened[0] = { ...reopened[0]!, status: "review" };
      const [lane] = buildLanes(board(reopened), { ...noFilters, projectIds: ["p"] });
      expect(lane!.bands.map((b) => [b.id, b.start, b.end])).toEqual([["e", 3, 4]]);
      expect(ids(lane!.cells.done)).toEqual([]);
      expect(lane!.epicChildren).toEqual({});
    });

    it("keeps the card when a search matches only a task inside it, with just the matching tasks", () => {
      const tasks = [
        doneEpic("e", "2026-02-01", { title: "Checkout" }),
        doneChild("a", "e", { title: "Address" }),
        doneChild("b", "e", { title: "Payment" }),
      ];
      const [byChild] = buildLanes(board(tasks), { ...noFilters, search: "pay" });
      expect(ids(byChild!.cells.done)).toEqual(["e"]);
      expect(ids(byChild!.epicChildren.e!)).toEqual(["b"]);
      const [byEpic] = buildLanes(board(tasks), { ...noFilters, search: "checkout" });
      expect(ids(byEpic!.epicChildren.e!).sort()).toEqual(["a", "b"]);
      expect(buildLanes(board(tasks), { ...noFilters, search: "nothing" })).toEqual([]);
    });

    it("lists archived tasks of the epic in the card when they are shown", () => {
      const archived = doneChild("old", "e", { archivedAt: "2026-01-01" });
      const [lane] = buildLanes(board([doneEpic("e", "2026-02-01"), doneChild("a", "e")]), noFilters, [archived]);
      expect(ids(lane!.epicChildren.e!).sort()).toEqual(["a", "old"]);
      expect(ids(lane!.cells.done)).toEqual(["e"]);
    });

    it("keeps its band when filtered to with ?epic=", () => {
      const tasks = [doneEpic("e", "2026-02-01"), doneChild("a", "e")];
      const [lane] = buildLanes(board(tasks), { ...noFilters, epicId: "e" });
      expect(lane!.bands.map((b) => b.id)).toEqual(["e"]);
      expect(ids(lane!.cells.done)).toEqual([]);
    });

    it("reuses the card's tasks across rebuilds until one of them changes", () => {
      const snapshot = board([doneEpic("e", "2026-02-01"), doneChild("a", "e"), task("loose")]);
      const first = buildLanes(snapshot, noFilters);
      const same = reuseUnchangedLanes(first, buildLanes({ ...snapshot, tasks: [...snapshot.tasks] }, noFilters));
      expect(same[0]).toBe(first[0]);
      const renamed = { ...snapshot, tasks: snapshot.tasks.map((t) => (t.id === "a" ? { ...t, title: "x" } : t)) };
      const next = reuseUnchangedLanes(first, buildLanes(renamed, noFilters));
      expect(next[0]!.epicChildren.e).not.toBe(first[0]!.epicChildren.e);
      expect(next[0]!.cells).toBe(first[0]!.cells);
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

  it("leaves priority tasks in their projects when the lane is off, and builds no empty lane", () => {
    expect(buildLanes(board(tasks), noFilters).map((l) => l.project.id)).toEqual(["p", "q"]);
    const none = buildLanes(board([task("c")]), withLane);
    expect(none.some((l) => l.priority)).toBe(false);
  });

  it("leaves a Done priority task in its project, and brings it back to the lane when reopened", () => {
    const done = task("f", { projectId: "p", priority: true, status: "done" });
    const lanes = buildLanes(board([done]), withLane);
    expect(lanes.map((l) => l.project.id)).toEqual(["p", "q"]);
    expect(lanes[0]!.cells.done.map((t) => t.id)).toEqual(["f"]);
    const reopened = buildLanes(board([{ ...done, status: "planned" }]), withLane);
    expect(reopened[0]!.priority).toBe(true);
  });

  it("keeps archived priority tasks in their project", () => {
    const lanes = buildLanes(board(tasks), withLane, [tasks[3]!]);
    expect(lanes[0]!.cells.backlog).toEqual([]);
    expect(lanes[1]!.cells.backlog.map((t) => t.id)).toEqual(["d"]);
  });

  it("shows whatever project is scoped to, and still applies the card filters", () => {
    expect(buildLanes(board(tasks), { ...withLane, projectIds: ["q"] }).map((l) => l.project.id)).toEqual([
      PRIORITY_ROW_ID,
      "q",
    ]);
    const filtered = buildLanes(board(tasks), { ...withLane, search: "zzz" });
    expect(filtered).toEqual([]);
    const search = buildLanes(board(tasks), { ...withLane, search: "b" });
    expect(search.map((l) => l.project.id)).toEqual([PRIORITY_ROW_ID]);
    expect(search[0]!.cells.planned.map((t) => t.id)).toEqual(["b"]);
  });

  it("is kept through reuseUnchangedLanes", () => {
    const first = buildLanes(board(tasks), withLane);
    const next = reuseUnchangedLanes(first, buildLanes(board(tasks), withLane));
    expect(next[0]).toBe(first[0]);
    const changed = reuseUnchangedLanes(first, buildLanes(board([...tasks, task("e", { priority: true })]), withLane));
    expect(changed[0]!.priority).toBe(true);
  });
});

describe("isInPriorityLane", () => {
  it("holds open priority tasks only", () => {
    expect(isInPriorityLane(task("a", { priority: true, status: "review" }))).toBe(true);
    expect(isInPriorityLane(task("a", { status: "review" }))).toBe(false);
    expect(isInPriorityLane(task("a", { priority: true, status: "done" }))).toBe(false);
    expect(isInPriorityLane(task("a", { priority: true, archivedAt: "2026-01-01T00:00:00.000Z" }))).toBe(false);
    expect(isInPriorityLane(task("a", { priority: true, kind: "epic" }))).toBe(false);
  });
});

describe("buildLanes: in progress only", () => {
  it("shows only In Progress cards, from every project", () => {
    const lanes = buildLanes(
      board([
        task("a", { projectId: "p", status: "in_progress" }),
        task("b", { projectId: "q", status: "in_progress" }),
        task("c", { projectId: "p", status: "planned" }),
      ]),
      { ...noFilters, inProgressOnly: true },
    );
    expect(lanes.map((l) => l.project.id)).toEqual(["p", "q"]);
    expect(lanes.flatMap((l) => STATUS_ALL.flatMap((s) => l.cells[s].map((t) => t.id)))).toEqual(["a", "b"]);
  });

  it("holds back a task whose epic is in progress", () => {
    const epic = task("e", { kind: "epic", status: "in_progress" });
    const lanes = buildLanes(
      board([
        epic,
        task("a", { status: "in_progress", parent: { id: "e", number: 1, title: "e" } }),
        task("b", { status: "planned", parent: { id: "e", number: 1, title: "e" } }),
      ]),
      { ...noFilters, inProgressOnly: true },
    );
    expect(lanes[0]!.bands[0]!.cells.planned).toEqual([]);
    expect(lanes[0]!.bands[0]!.cells.in_progress.map((t) => t.id)).toEqual(["a"]);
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

describe("buildLanes: a search from before there were typed filters", () => {
  it("still finds the text it has", () => {
    const tasks = [task("a", { title: "Support label:bug in the search" }), task("b", { labels: ["bug"] })];
    const { text } = readFilters({ q: "label:bug" });
    const [lane] = buildLanes(board(tasks), { ...noFilters, search: text });
    expect(lane!.cells.backlog.map((t) => t.id)).toEqual(["a"]);
  });
});

describe("buildLanes: task filters", () => {
  const ids = (lanes: ReturnType<typeof buildLanes>) =>
    lanes.flatMap((l) => STATUS_ALL.flatMap((s) => l.cells[s].map((t) => t.id)));
  const own: TaskOwnFilters = EMPTY_FILTERS;

  it("filters by status, tier, Sail flag and blocked", () => {
    const tasks = [
      task("a", { status: "review", blocked: true, sail: true, suggestedModel: { tier: "deep", reason: null } }),
      task("b", { status: "review" }),
      task("c", { status: "planned", blocked: true }),
    ];
    const run = (taskFilters: Partial<TaskOwnFilters>) =>
      ids(buildLanes(board(tasks), { ...noFilters, taskFilters: { ...own, ...taskFilters } }));
    expect(run({ statuses: ["review"] })).toEqual(["a", "b"]);
    expect(run({ blocked: true })).toEqual(["c", "a"]);
    expect(run({ tiers: ["deep"] })).toEqual(["a"]);
    expect(run({ tiers: ["none"] })).toEqual(["c", "b"]);
    expect(run({ sail: ["on"] })).toEqual(["a"]);
    expect(run({ statuses: ["review"], blocked: true })).toEqual(["a"]);
  });

  it("leaves out by the card itself, an epic without tasks among them", () => {
    const parent = { id: "e", number: 1, title: "e" };
    const tasks = [
      task("e", { kind: "epic", labels: ["docs"] }),
      task("a", { parent }),
      task("b", { parent, labels: ["docs"] }),
      task("f", { kind: "epic", labels: ["docs"] }),
      task("g", { kind: "epic" }),
    ];
    const lanes = buildLanes(board(tasks), { ...noFilters, taskFilters: readFilters({ not: "label:docs" }) });
    expect(lanes[0]!.bands.map((band) => [band.id, band.cells.backlog.map((t) => t.id)])).toEqual([
      ["e", ["a"]],
      ["g", []],
    ]);
  });

  it("leaves no empty band for an epic whose tasks are all left out", () => {
    const parent = { id: "e", number: 1, title: "e" };
    const child = task("a", {
      parent,
      labels: ["docs"],
      blocked: true,
      suggestedModel: { tier: "deep", reason: null },
      progress: { done: 0, total: 2 },
    });
    const tasks = [task("e", { kind: "epic" }), child];
    const lanes = (not: string, search = "") =>
      buildLanes(board(tasks), { ...noFilters, search, taskFilters: readFilters({ not }) });
    for (const not of ["tier:deep", "is:blocked", "has:plan", "label:docs", "status:backlog"])
      expect([not, lanes(not)]).toEqual([not, []]);
    expect(lanes("tier:deep", "e")).toEqual([]);
    expect(lanes("tier:light")[0]!.bands.map((b) => b.id)).toEqual(["e"]);
  });

  it("leaves no empty band when a minus filter takes the tasks that the other filters keep", () => {
    const parent = { id: "e", number: 1, title: "e" };
    const tasks = [
      task("e", { kind: "epic", status: "backlog" }),
      task("a", { parent, status: "backlog", labels: ["docs"] }),
      task("b", { parent, status: "planned" }),
    ];
    const lanes = (params: BoardFilterParams) =>
      buildLanes(board(tasks), { ...noFilters, taskFilters: readFilters(params) });
    expect(lanes({ status: "backlog", not: "label:docs" })).toEqual([]);
    expect(lanes({ status: "backlog", not: "label:ui" })[0]!.bands.map((b) => b.id)).toEqual(["e"]);

    // Also when the task it took was in the priority lane.
    const urgent = tasks.map((t) => (t.id === "a" ? { ...t, priority: true } : t));
    const taskFilters = readFilters({ status: "backlog", not: "label:docs" });
    expect(buildLanes(board(urgent), { ...noFilters, priorityLane: true, taskFilters })).toEqual([]);
  });

  it("keeps an epic found by its description, whatever a minus filter does with its tasks", () => {
    const parent = { id: "e", number: 1, title: "e" };
    const tasks = [
      task("e", { kind: "epic" }),
      task("a", { parent, labels: ["docs"] }),
      task("b", { parent, labels: ["ui"] }),
    ];
    const bands = (not: string) =>
      buildLanes(board(tasks), {
        ...noFilters,
        search: "abandonment",
        descriptions: new Map([["e", "abandonment"]]),
        taskFilters: readFilters({ not }),
      }).flatMap((lane) => lane.bands.map((band) => band.id));
    expect(bands("label:api")).toEqual(["e"]);
    expect(bands("label:docs")).toEqual(["e"]);
    expect(bands("label:docs,label:ui")).toEqual(["e"]);
  });

  it("leaves no empty band for the one epic filtered to when another filter takes its tasks", () => {
    const parent = { id: "e", number: 1, title: "e" };
    const tasks = [task("e", { kind: "epic", title: "Checkout" }), task("a", { parent, labels: ["docs"] }), task("b")];
    const bands = (params: BoardFilterParams, search = "") =>
      buildLanes(board(tasks), {
        ...noFilters,
        search,
        epicId: "e",
        labels: readFilters(params).labels,
        taskFilters: readFilters(params),
      }).flatMap((lane) => lane.bands.map((band) => [band.id, band.cells.backlog.length]));
    expect(bands({})).toEqual([["e", 1]]);
    expect(bands({ labels: "docs" })).toEqual([["e", 1]]);
    expect(bands({}, "checkout")).toEqual([["e", 1]]);
    for (const params of [{ not: "label:docs" }, { status: "done" }, { labels: "ui" }, { tier: "deep" }])
      expect([params, bands(params)]).toEqual([params, []]);
    expect(bands({}, "payment")).toEqual([]);
    // One without tasks still shows while it alone is asked for.
    const empty = buildLanes(board([task("f", { kind: "epic" })]), { ...noFilters, epicId: "f" });
    expect(empty[0]!.bands.map((band) => band.id)).toEqual(["f"]);
  });

  it("filters to tasks that need approval, and leaves no epic band without one", () => {
    const origin = { kind: "client", id: "d1", name: "laptop", cameFrom: null } as const;
    const approved = { how: "start", by: null, at: "2026-01-01T00:00:00.000Z", trust: null } as const;
    const lanes = buildLanes(
      board([
        task("e", { kind: "epic" }),
        task("a", { gate: { origin, approval: null, needed: true, version: "v1" } }),
        task("b", { gate: { origin, approval: approved, needed: false, version: null } }),
        // A task from before the gate has none.
        task("c"),
      ]),
      { ...noFilters, taskFilters: { ...own, approval: true } },
    );
    expect(ids(lanes)).toEqual(["a"]);
    expect(lanes.flatMap((l) => l.bands)).toEqual([]);
  });

  it("filters to priority tasks, which stay in the priority lane", () => {
    const lanes = buildLanes(board([task("a", { priority: true, status: "planned" }), task("b")]), {
      ...noFilters,
      priorityLane: true,
      taskFilters: { ...own, priority: true },
    });
    expect(lanes.map((l) => l.project.id)).toEqual([PRIORITY_ROW_ID]);
    expect(ids(lanes)).toEqual(["a"]);
  });

  it("leaves no empty band for tier, Sail, blocked or priority filters, which describe tasks, not epics", () => {
    const epic = task("e", { kind: "epic" });
    const deep = { tier: "deep", reason: null } as const;
    const child = task("a", { parent: { id: "e", number: 1, title: "e" }, suggestedModel: deep, sail: true });
    const lanes = (taskFilters: Partial<TaskOwnFilters>) =>
      buildLanes(board([epic, child]), { ...noFilters, taskFilters: { ...own, ...taskFilters } });
    expect(lanes({ tiers: ["none"] })).toEqual([]);
    expect(lanes({ sail: ["default"] })).toEqual([]);
    expect(lanes({ blocked: true })).toEqual([]);
    expect(lanes({ tiers: ["deep"] })[0]!.bands.map((b) => b.id)).toEqual(["e"]);
  });

  it("holds an epic's children to the filter, and drops an epic left with none", () => {
    const epic = task("e", { kind: "epic", status: "in_progress" });
    const empty = task("e2", { kind: "epic" });
    const child = (id: string, status: TaskSummary["status"]) =>
      task(id, { status, parent: { id: "e", number: 1, title: "e" } });
    const lanes = buildLanes(board([epic, empty, child("a", "review"), child("b", "planned")]), {
      ...noFilters,
      taskFilters: { ...own, statuses: ["review"] },
    });
    expect(lanes[0]!.bands.map((b) => b.id)).toEqual(["e"]);
    expect(lanes[0]!.bands[0]!.cells.review.map((t) => t.id)).toEqual(["a"]);
    expect(lanes[0]!.bands[0]!.cells.planned).toEqual([]);
  });
});

const STATUS_ALL = ["backlog", "planned", "in_progress", "review", "done"] as const;

describe("buildLanes: column sorts", () => {
  const sorts = { backlog: "created_desc" } as const;

  it("sorts loose cells and epic bands by their column's sort, leaving other columns alone", () => {
    const epic = task("e", { kind: "epic", number: 9 });
    const parent = { id: "e", number: 9, title: "e" };
    const tasks = [
      epic,
      task("old", { position: "a1", createdAt: "2026-01-01" }),
      task("new", { position: "a2", createdAt: "2026-01-05" }),
      task("band-old", { parent, position: "a1", createdAt: "2026-01-01" }),
      task("band-new", { parent, position: "a2", createdAt: "2026-01-05" }),
      task("p-old", { status: "planned", position: "a1", createdAt: "2026-01-01" }),
      task("p-new", { status: "planned", position: "a2", createdAt: "2026-01-05" }),
    ];
    const [lane] = buildLanes(board(tasks), noFilters, [], sorts);
    expect(lane!.cells.backlog.map((t) => t.id)).toEqual(["new", "old"]);
    expect(lane!.bands[0]!.cells.backlog.map((t) => t.id)).toEqual(["band-new", "band-old"]);
    expect(lane!.cells.planned.map((t) => t.id)).toEqual(["p-old", "p-new"]);
  });

  it("keeps the priority lane grouped by project, sorted within each", () => {
    const tasks = [
      task("q-new", { projectId: "q", priority: true, createdAt: "2026-01-09" }),
      task("p-old", { projectId: "p", priority: true, position: "a1", createdAt: "2026-01-01" }),
      task("p-new", { projectId: "p", priority: true, position: "a2", createdAt: "2026-01-05" }),
    ];
    const [lane] = buildLanes(board(tasks), { ...noFilters, priorityLane: true }, [], sorts);
    expect(lane!.priority).toBe(true);
    expect(lane!.cells.backlog.map((t) => t.id)).toEqual(["p-new", "p-old", "q-new"]);
  });
});

describe("attentionDetail", () => {
  // U1: the sidebar row's subtitle repeated its own badge ("Choose a machine" over "Choose a machine: Sail can't…").
  it("drops the words the badge already says", () => {
    expect(attentionDetail({ kind: "blocked_step", message: "Blocked: agree limits" })).toBe("Agree limits");
  });

  // code-web-astra R5: the badge is the whole prompt; the card says it too.
  it("says nothing under Choose a machine", () => {
    expect(
      attentionDetail({ kind: "choose_machine", message: "Choose a machine: Sail can't start this without one" }),
    ).toBeNull();
  });

  it("says nothing when the message is the badge", () => {
    expect(attentionDetail({ kind: "import_failed", message: "Import failed" })).toBeNull();
  });

  it("keeps a message that adds something", () => {
    expect(attentionDetail({ kind: "pr_checks_failing", message: "#87 checks failing" })).toBe("#87 checks failing");
  });
});

describe("screenshotsLabel", () => {
  it("counts a task's screenshots in Review only", () => {
    expect(screenshotsLabel(task("a", { status: "review", screenshots: 3 }))).toBe("3 screenshots");
    expect(screenshotsLabel(task("a", { status: "review", screenshots: 1 }))).toBe("1 screenshot");
    expect(screenshotsLabel(task("a", { status: "review", screenshots: 0 }))).toBeNull();
    expect(screenshotsLabel(task("a", { status: "review" }))).toBeNull();
    expect(screenshotsLabel(task("a", { status: "done", screenshots: 3 }))).toBeNull();
  });
});
