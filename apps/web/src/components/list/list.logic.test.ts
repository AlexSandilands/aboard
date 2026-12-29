import type { AttentionReason, BoardSnapshot, Project, TaskLink, TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { buildLanes, type BoardFilters } from "~/components/board/board.logic";
import { readFilters } from "~/components/board/boardFilters.logic";
import type { ColumnSorts } from "~/components/board/columnSort.logic";
import { REVEAL_EXPIRY_MS } from "~/components/board/reveal.logic";
import {
  attentionDot,
  emptyBecause,
  epicSummary,
  flattenGroups,
  isFolded,
  isNarrowed,
  laneTaskCount,
  listGroups,
  listRevealStep,
  needAction,
  needsPlanToMove,
  nextListSort,
  otherProjectMatches,
  othersUnder,
  pageAt,
  placeInList,
  readListView,
  reuseUnchangedGroups,
  shownStep,
  shownTaskCount,
  sortGroups,
  sortTasks,
  splitMatches,
  tabAfterKey,
  tabTotals,
  taskNow,
  withFolded,
  type ListColumn,
  type ListSort,
} from "./list.logic";

const project = (id: string) => ({ id, title: id, collapsed: false }) as Project;

function task(id: string, overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    number: 1,
    projectId: "p",
    kind: "task",
    parent: null,
    title: id,
    status: "backlog",
    position: "a0",
    archivedAt: null,
    createdAt: "",
    updatedAt: "",
    statusChangedAt: "",
    labels: [],
    blockedBy: [],
    blocks: [],
    blocked: false,
    progress: { done: 0, total: 0 },
    links: [],
    attention: [],
    sail: null,
    priority: false,
    manual: false,
    dueDate: null,
    ...overrides,
  } as TaskSummary;
}

const board = (tasks: TaskSummary[], projects = [project("p"), project("q")]) => ({ projects, tasks }) as BoardSnapshot;

const noFilters: BoardFilters = { projectIds: [], search: "", attentionOnly: false, hasPrOnly: false, labels: [] };

const groupsOf = (tasks: TaskSummary[], sorts: ColumnSorts = {}, filters = noFilters) => {
  const b = board(tasks);
  return listGroups(
    buildLanes(b, filters, [], sorts),
    sorts,
    b.projects.map((p) => p.id),
  );
};
const ids = (tasks: ReadonlyArray<TaskSummary>) => tasks.map((t) => t.id);

const reason = (kind: AttentionReason["kind"], severity: AttentionReason["severity"] = "warning", key = "k") =>
  ({ kind, severity, message: kind, key, fingerprint: "" }) as AttentionReason;

const prLink = (id: string, url: string) => ({ id, kind: "pr", url, ref: null, snapshot: null }) as unknown as TaskLink;
const waiting = { sail: true, status: "planned", gate: { origin: null, approval: null, needed: true, version: "v" } };

describe("listGroups", () => {
  it("lists loose tasks and an epic's together, without the epic", () => {
    const epic = task("e", { kind: "epic", number: 9 });
    const parent = { id: "e", number: 9, title: "e" } as TaskSummary["parent"];
    const groups = groupsOf([
      epic,
      task("a", { position: "a1" }),
      task("b", { position: "a0", parent }),
      task("c", { status: "review", parent }),
    ]);
    expect(ids(groups.backlog)).toEqual(["b", "a"]);
    expect(ids(groups.review)).toEqual(["c"]);
  });

  it("keeps a finished epic's tasks in Done, without the epic", () => {
    const parent = { id: "e", number: 9, title: "e" } as TaskSummary["parent"];
    const groups = groupsOf([
      task("e", { kind: "epic", status: "done", statusChangedAt: "3" }),
      task("a", { status: "done", statusChangedAt: "1", parent }),
      task("b", { status: "done", statusChangedAt: "2" }),
    ]);
    expect(ids(groups.done)).toEqual(["b", "a"]);
  });

  it("puts priority tasks first, except in Done", () => {
    const groups = groupsOf([
      task("a", { position: "a0" }),
      task("star", { position: "a1", priority: true }),
      task("old star", { status: "done", statusChangedAt: "1", priority: true }),
      task("new", { status: "done", statusChangedAt: "2" }),
    ]);
    expect(ids(groups.backlog)).toEqual(["star", "a"]);
    expect(ids(groups.done)).toEqual(["new", "old star"]);
  });

  it("follows the projects' order by hand, and mixes them in a sorted column", () => {
    const tasks = [
      task("q1", { projectId: "q", position: "a0", updatedAt: "2" }),
      task("p1", { position: "a5", updatedAt: "1" }),
      task("p2", { position: "a6", updatedAt: "3" }),
    ];
    expect(ids(groupsOf(tasks).backlog)).toEqual(["p1", "p2", "q1"]);
    expect(ids(groupsOf(tasks, { backlog: "updated" }).backlog)).toEqual(["p2", "q1", "p1"]);
  });
});

describe("laneTaskCount", () => {
  it("counts loose tasks, those in bands and those of finished epics, but no epics", () => {
    const parent = (id: string) => ({ id, number: 1, title: id }) as TaskSummary["parent"];
    const tasks = [
      task("loose"),
      task("open", { kind: "epic" }),
      task("a", { parent: parent("open"), status: "review" }),
      task("b", { parent: parent("open") }),
      task("finished", { kind: "epic", status: "done" }),
      task("c", { parent: parent("finished"), status: "done" }),
      task("empty", { kind: "epic", projectId: "q" }),
    ];
    expect(laneTaskCount(buildLanes(board(tasks), noFilters))).toBe(4);
    expect(laneTaskCount(buildLanes(board([task("empty", { kind: "epic" })]), noFilters))).toBe(0);
    expect(laneTaskCount([])).toBe(0);
  });
});

describe("otherProjectMatches", () => {
  const tasks = [
    task("mine pay"),
    task("their pay", { projectId: "q", status: "review" }),
    task("their pay too", { projectId: "q" }),
    task("their other", { projectId: "q" }),
  ];

  it("finds a search's matches outside the chosen projects, in the columns' order", () => {
    const found = otherProjectMatches(board(tasks), { ...noFilters, projectIds: ["p"], search: "pay" }, [], {});
    expect(ids(found)).toEqual(["their pay too", "their pay"]);
  });

  it("keeps to the other filters", () => {
    const filters = { ...noFilters, projectIds: ["p"], search: "pay", hasPrOnly: true };
    expect(otherProjectMatches(board(tasks), filters, [], {})).toEqual([]);
  });

  it("finds nothing without a search, or with every project shown", () => {
    expect(otherProjectMatches(board(tasks), { ...noFilters, projectIds: ["p"] }, [], {})).toEqual([]);
    expect(otherProjectMatches(board(tasks), { ...noFilters, search: "pay" }, [], {})).toEqual([]);
    expect(otherProjectMatches(board(tasks), { ...noFilters, projectIds: ["p", "q"], search: "pay" }, [], {})).toEqual(
      [],
    );
  });
});

describe("shownTaskCount", () => {
  const tasks = [
    task("mine pay"),
    task("their pay", { projectId: "q" }),
    task("their urgent pay", { projectId: "q", priority: true }),
  ];
  const count = (view: "board" | "list", filters: Partial<BoardFilters>) =>
    shownTaskCount(view, board(tasks), { ...noFilters, ...filters });

  it("counts the board's priority lane, which has other projects' tasks too", () => {
    expect(count("board", { projectIds: ["p"] })).toBe(2);
    expect(count("list", { projectIds: ["p"] })).toBe(1);
  });

  it("counts what a search finds in other projects on the list", () => {
    expect(count("list", { projectIds: ["p"], search: "pay" })).toBe(3);
    expect(count("board", { projectIds: ["p"], search: "pay" })).toBe(2);
    expect(count("list", { search: "pay" })).toBe(3);
  });
});

describe("reuseUnchangedGroups", () => {
  it("keeps every status but the one that changed", () => {
    const [a, b] = [task("a"), task("b", { status: "review" })];
    const before = groupsOf([a, b]);
    expect(reuseUnchangedGroups(before, groupsOf([a, b]))).toBe(before);
    const after = reuseUnchangedGroups(before, groupsOf([a, { ...b, title: "new" }]));
    expect(after.backlog).toBe(before.backlog);
    expect(after.review).not.toBe(before.review);
  });
});

describe("attentionDot", () => {
  it("shows the worst of the tasks' reasons, leaving finished ones out", () => {
    const warned = task("w", { attention: [reason("agent_request")] });
    const failed = task("f", { attention: [reason("pr_checks_failing", "error")] });
    expect(attentionDot([task("a")])).toBeNull();
    expect(attentionDot([task("a"), warned])).toBe("warning");
    expect(attentionDot([warned, failed])).toBe("error");
    expect(attentionDot([{ ...failed, status: "done" }])).toBeNull();
  });

  it("counts a task that waits for the owner's yes", () => {
    expect(attentionDot([task("a", waiting as Partial<TaskSummary>)])).toBe("warning");
  });
});

describe("taskNow", () => {
  const blocker = { id: "x", number: 4, title: "x", status: "planned" } as TaskSummary["blockedBy"][number];
  const blocked = task("a", { blocked: true, blockedBy: [blocker] });

  it("puts what needs the user before work going on, and that before a lock", () => {
    const top = reason("session_failed", "error");
    expect(taskNow({ ...blocked, attention: [reason("agent_request"), top] }, true)).toEqual({
      kind: "attention",
      reason: top,
    });
    expect(taskNow({ ...blocked, ...waiting } as TaskSummary, true)).toEqual({ kind: "approval" });
    expect(taskNow(blocked, true)).toEqual({ kind: "working" });
    expect(taskNow(blocked, false)).toEqual({ kind: "blocked", label: "Blocked by #4" });
    expect(taskNow(task("a"), false)).toBeNull();
  });

  it("sees a thread or session at work", () => {
    const link = (kind: string, status: string) => ({ id: "l", kind, snapshot: { status } }) as unknown as TaskLink;
    expect(taskNow(task("a", { links: [link("t3_thread", "working")] }), false)).toEqual({ kind: "working" });
    expect(taskNow(task("a", { links: [link("agent_session", "busy")] }), false)).toEqual({ kind: "working" });
    expect(taskNow(task("a", { links: [link("t3_thread", "idle")] }), false)).toBeNull();
  });
});

describe("sortTasks", () => {
  const none = () => false;
  const sorted = (tasks: TaskSummary[], column: ListColumn, direction: ListSort["direction"], sailRuns = none) =>
    ids(sortTasks(tasks, { column, direction }, sailRuns));

  it("leaves the tasks as they are without a sort", () => {
    const tasks = [task("b"), task("a")];
    expect(sortTasks(tasks, null, none)).toBe(tasks);
  });

  it("sorts by the column alone, both ways: priority and projects don't count", () => {
    const tasks = [
      task("star", { number: 1, priority: true }),
      task("three", { number: 3, projectId: "q" }),
      task("two", { number: 2 }),
    ];
    expect(sorted(tasks, "number", "desc")).toEqual(["three", "two", "star"]);
    expect(sorted(tasks, "number", "asc")).toEqual(["star", "two", "three"]);
  });

  it("gives ties to the newest created, both ways", () => {
    const tasks = [
      task("old", { title: "Same", createdAt: "1" }),
      task("new", { title: "same", createdAt: "3" }),
      task("mid", { title: "SAME", createdAt: "2" }),
    ];
    expect(sorted(tasks, "task", "asc")).toEqual(["new", "mid", "old"]);
    expect(sorted(tasks, "task", "desc")).toEqual(["new", "mid", "old"]);
  });

  it("reads titles without case, and their numbers as numbers", () => {
    const tasks = ["step 10", "Step 9", "apple", "Banana"].map((title) => task(title));
    expect(sorted(tasks, "task", "asc")).toEqual(["apple", "Banana", "Step 9", "step 10"]);
  });

  it("sorts progress by the share done, with no plan last both ways", () => {
    const tasks = [
      task("none"),
      task("half", { progress: { done: 5, total: 10 } }),
      task("all", { progress: { done: 1, total: 1 } }),
      task("not begun", { progress: { done: 0, total: 4 } }),
    ];
    expect(sorted(tasks, "progress", "desc")).toEqual(["all", "half", "not begun", "none"]);
    expect(sorted(tasks, "progress", "asc")).toEqual(["not begun", "half", "all", "none"]);
  });

  it("sorts Now by what needs the user, work going on and a lock, Sail's runs included", () => {
    const blocker = { id: "x", number: 4, title: "x", status: "planned" } as TaskSummary["blockedBy"][number];
    const tasks = [
      task("quiet"),
      task("locked", { blocked: true, blockedBy: [blocker] }),
      task("sailing"),
      task("waits", waiting as Partial<TaskSummary>),
      task("asks", { attention: [reason("agent_request")] }),
      task("failed", { attention: [reason("session_failed", "error")] }),
    ];
    const sailRuns = (id: string) => id === "sailing";
    const order = ["failed", "asks", "waits", "sailing", "locked"];
    expect(ids(sortTasks(tasks, { column: "now", direction: "asc" }, sailRuns))).toEqual([...order, "quiet"]);
    expect(ids(sortTasks(tasks, { column: "now", direction: "desc" }, sailRuns))).toEqual([
      ...order.toReversed(),
      "quiet",
    ]);
  });

  it("sorts by the state of the pull request the row shows, with none last", () => {
    const pr = (state: string | null) =>
      ({ ...prLink("l", "https://l"), snapshot: state && { state } }) as unknown as TaskLink;
    const tasks = [
      task("none"),
      task("unread", { links: [pr(null)] }),
      task("merged", { links: [pr("merged"), pr("open")] }),
      task("draft", { links: [pr("draft")] }),
      task("open", { links: [pr("open")] }),
      task("closed", { links: [pr("closed")] }),
    ];
    expect(sorted(tasks, "pr", "asc")).toEqual(["open", "draft", "merged", "closed", "unread", "none"]);
    expect(sorted(tasks, "pr", "desc")).toEqual(["unread", "closed", "merged", "draft", "open", "none"]);
  });

  it("sorts by the first label, and by when a task was updated", () => {
    const tasks = [
      task("web", { labels: ["web", "api"], updatedAt: "2026-01-02T00:00:00.000Z" }),
      task("none", { updatedAt: "2026-01-03T00:00:00.000Z" }),
      task("bug", { labels: ["bug"], updatedAt: "2026-01-01T00:00:00.000Z" }),
    ];
    expect(sorted(tasks, "labels", "asc")).toEqual(["bug", "web", "none"]);
    expect(sorted(tasks, "labels", "desc")).toEqual(["web", "bug", "none"]);
    expect(sorted(tasks, "updated", "desc")).toEqual(["none", "web", "bug"]);
  });
});

describe("sortGroups", () => {
  const sort: ListSort = { column: "updated", direction: "desc" };
  const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`;
  const build = (tasks: TaskSummary[]) => sortGroups(groupsOf(tasks), sort, () => false);
  const a = task("a", { updatedAt: at(1) });
  const b = task("b", { updatedAt: at(2) });
  const c = task("c", { updatedAt: at(1), status: "review" });

  it("sorts each status on its own", () => {
    expect(ids(build([a, b, c]).backlog)).toEqual(["b", "a"]);
    expect(ids(build([a, b, c]).review)).toEqual(["c"]);
  });

  it("keeps the statuses an update doesn't touch, and the other tasks of the one it does", () => {
    const before = build([a, b, c]);
    expect(reuseUnchangedGroups(before, build([a, b, c]))).toBe(before);
    const after = reuseUnchangedGroups(before, build([{ ...a, updatedAt: at(3) }, b, c]));
    expect(ids(after.backlog)).toEqual(["a", "b"]);
    expect(after.backlog[1]).toBe(b);
    expect(after.review).toBe(before.review);
  });
});

describe("nextListSort", () => {
  it("sorts the useful way first, then the other, then not at all", () => {
    const first = nextListSort(null, "updated");
    expect(first).toEqual({ column: "updated", direction: "desc" });
    const second = nextListSort(first, "updated");
    expect(second).toEqual({ column: "updated", direction: "asc" });
    expect(nextListSort(second, "updated")).toBeNull();
    expect(nextListSort(nextListSort(null, "task"), "task")).toEqual({ column: "task", direction: "desc" });
  });

  it("starts afresh on another heading", () => {
    expect(nextListSort({ column: "updated", direction: "asc" }, "task")).toEqual({ column: "task", direction: "asc" });
  });
});

describe("needAction", () => {
  const actionFor = (t: TaskSummary) => needAction(t, taskNow(t, false));

  it("offers what the app has for the reason", () => {
    expect(actionFor(task("a", waiting as Partial<TaskSummary>))).toEqual({ kind: "approve" });
    expect(actionFor(task("a", { attention: [reason("session_needs_input")] }))).toEqual({ kind: "answer" });
    expect(actionFor(task("a", { attention: [reason("sail")] }))).toBeNull();
    expect(actionFor(task("a"))).toBeNull();
  });

  it("opens the pull request the reason is about", () => {
    const links = [prLink("one", "https://one"), prLink("two", "https://two")];
    const attention = [reason("pr_conflict", "warning", "pr:two:conflict")];
    expect(actionFor(task("a", { links, attention }))).toEqual({ kind: "pr", url: "https://two" });
    expect(actionFor(task("a", { links: [], attention }))).toBeNull();
  });
});

describe("folded sections", () => {
  it("starts with Done folded, but not in a narrowed list", () => {
    expect(isFolded({}, "done", false)).toBe(true);
    expect(isFolded({}, "done", true)).toBe(false);
    expect(isFolded({}, "backlog", false)).toBe(false);
  });

  it("keeps the user's choice, and forgets one that is the default again", () => {
    const unfolded = withFolded({}, "done", false, false);
    expect(unfolded).toEqual({ done: false });
    expect(withFolded(unfolded, "done", true, false)).toEqual({});
    const searching = withFolded({}, "done", true, true);
    expect(isFolded(searching, "done", true)).toBe(true);
  });
});

describe("readListView", () => {
  it("reads back what was saved", () => {
    const sort = { column: "updated", direction: "asc" };
    const saved = { view: "list", folded: { done: false }, compact: true, sort };
    expect(readListView(saved)).toEqual(saved);
  });

  it("falls back to the defaults for what it doesn't know", () => {
    const defaults = { view: null, folded: {}, compact: false, sort: null };
    expect(readListView(undefined)).toEqual(defaults);
    expect(readListView("list")).toEqual(defaults);
    expect(readListView({ view: "calendar", folded: { done: "no", other: true }, compact: "yes" })).toEqual(defaults);
    expect(readListView({ folded: "done" })).toEqual(defaults);
    for (const sort of [
      "updated",
      null,
      { column: "status", direction: "asc" },
      { column: "toString", direction: "asc" },
      { column: "updated", direction: "up" },
    ])
      expect(readListView({ sort })).toEqual(defaults);
  });
});

describe("isNarrowed", () => {
  it("counts search and filters, not Show archived", () => {
    expect(isNarrowed(readFilters({}))).toBe(false);
    expect(isNarrowed(readFilters({ archived: true }))).toBe(false);
    expect(isNarrowed(readFilters({ q: "pay" }))).toBe(true);
    expect(isNarrowed(readFilters({ mistakes: "status:reviw" }))).toBe(false);
    expect(isNarrowed(readFilters({ not: "label:docs" }))).toBe(true);
  });
});

describe("emptyBecause", () => {
  const none = { backlog: [], planned: [], in_progress: [], review: [], done: [] };
  it("blames the filters only when they leave nothing in any status", () => {
    expect(emptyBecause(none, [], true)).toBe("filters");
    expect(emptyBecause({ ...none, review: [task("a")] }, [], true)).toBe("status");
    expect(emptyBecause(none, [], false)).toBe("status");
  });

  it("doesn't blame them while another project has a match", () => {
    expect(emptyBecause(none, [task("a", { projectId: "q" })], true)).toBe("status");
  });
});

describe("othersUnder", () => {
  const others = [task("a", { projectId: "q" }), task("b", { projectId: "r", status: "done" })];
  it("keeps other projects' matches to the tab's status", () => {
    expect(ids(othersUnder(others, "all"))).toEqual(["a", "b"]);
    expect(ids(othersUnder(others, "done"))).toEqual(["b"]);
    expect(othersUnder(others, "in_progress")).toEqual([]);
  });
});

describe("tabTotals", () => {
  it("counts another project's match, and what it needs, where the chosen projects have none", () => {
    const failed = task("a", { projectId: "q", status: "review", attention: [reason("pr_checks_failing", "error")] });
    const totals = (tab: "all" | "review" | "planned") => tabTotals(groupsOf([]), [failed], tab);
    expect(totals("all")).toEqual({ count: 1, dot: "error" });
    expect(totals("review")).toEqual({ count: 1, dot: "error" });
    expect(totals("planned")).toEqual({ count: 0, dot: null });
  });

  it("adds them to the chosen projects' tasks", () => {
    const groups = groupsOf([task("a"), task("b", { status: "review" })]);
    const others = [task("c", { projectId: "q", attention: [reason("agent_request")] })];
    expect(tabTotals(groups, others, "all")).toEqual({ count: 3, dot: "warning" });
    expect(tabTotals(groups, others, "backlog")).toEqual({ count: 2, dot: "warning" });
    expect(tabTotals(groups, others, "review")).toEqual({ count: 1, dot: null });
  });
});

describe("placeInList", () => {
  it("says where a task is", () => {
    const groups = groupsOf([task("a", { status: "review" })]);
    expect(placeInList(groups, [], "a")).toEqual({ status: "review", other: false });
    expect(placeInList(groups, [task("b")], "b")).toEqual({ status: "backlog", other: true });
    expect(placeInList(groups, [], "b")).toBeNull();
    expect(flattenGroups(groups)).toHaveLength(1);
  });
});

describe("splitMatches", () => {
  const marked = (text: string, search: string) =>
    splitMatches(text, search)
      .map((part) => (part.match ? `[${part.text}]` : part.text))
      .join("");

  it("marks every match, whatever its case, and keeps the title's own letters", () => {
    expect(marked("Pay later, pay now", "PAY")).toBe("[Pay] later, [pay] now");
    expect(marked("Pay", " pay ")).toBe("[Pay]");
    expect(marked("İstanbul pay", "pay")).toBe("İstanbul [pay]");
  });

  it("marks each word and phrase, but no typed filter", () => {
    expect(marked("Rate limits (per minute)", '(per "rate limit" status:reviw minute')).toBe(
      "[Rate limit]s [(per] [minute])",
    );
  });

  it("leaves a title alone that the search found by something else", () => {
    expect(splitMatches("Pay later", "#12")).toEqual([{ text: "Pay later", match: false }]);
    expect(splitMatches("Pay later", "")).toEqual([{ text: "Pay later", match: false }]);
  });
});

describe("tabAfterKey", () => {
  const tabs = ["a", "b", "c"] as const;

  it("goes to the neighbour, round the ends, and to the first and last", () => {
    expect(tabAfterKey(tabs, "a", "ArrowRight")).toBe("b");
    expect(tabAfterKey(tabs, "c", "ArrowRight")).toBe("a");
    expect(tabAfterKey(tabs, "a", "ArrowLeft")).toBe("c");
    expect(tabAfterKey(tabs, "b", "Home")).toBe("a");
    expect(tabAfterKey(tabs, "b", "End")).toBe("c");
  });

  it("leaves other keys alone", () => {
    expect(tabAfterKey(tabs, "b", "Enter")).toBeNull();
  });
});

describe("listRevealStep", () => {
  const input = {
    age: 0,
    place: { status: "review" as const, other: false },
    showing: () => true,
    turned: false,
    drawn: () => true,
  };

  it("scrolls once the row is drawn, and waits until then", () => {
    expect(listRevealStep(input)).toEqual({ kind: "scroll" });
    expect(listRevealStep({ ...input, drawn: () => false })).toEqual({ kind: "wait" });
  });

  it("turns to the task's status first, once", () => {
    expect(listRevealStep({ ...input, showing: () => false })).toEqual({ kind: "turn", place: input.place });
    expect(listRevealStep({ ...input, showing: () => false, turned: true })).toEqual({ kind: "wait" });
  });

  it("turns to another project's match too, which is only under All and its own status", () => {
    const place = { status: "done" as const, other: true };
    expect(listRevealStep({ ...input, place, showing: () => false })).toEqual({ kind: "turn", place });
    expect(listRevealStep({ ...input, place, showing: ({ other }) => other })).toEqual({ kind: "scroll" });
  });

  it("gives up on a task the filters hide, and on an old request", () => {
    expect(listRevealStep({ ...input, place: null })).toEqual({ kind: "drop", reason: "hidden" });
    expect(listRevealStep({ ...input, age: REVEAL_EXPIRY_MS + 1 })).toEqual({ kind: "drop", reason: "expired" });
  });
});

describe("pageAt", () => {
  it("is the page that is more than half in view, never past the ends", () => {
    expect(pageAt(0, 400, 5)).toBe(0);
    expect(pageAt(190, 400, 5)).toBe(0);
    expect(pageAt(210, 400, 5)).toBe(1);
    // Safari's bounce at either end.
    expect(pageAt(-300, 400, 5)).toBe(0);
    expect(pageAt(1900, 400, 5)).toBe(4);
  });
});

describe("what a row says", () => {
  it("asks for a plan only where a move out of Backlog needs one", () => {
    expect(needsPlanToMove(task("a"))).toBe(true);
    expect(needsPlanToMove(task("a", { manual: true }))).toBe(false);
    expect(needsPlanToMove(task("a", { progress: { done: 0, total: 3 } }))).toBe(false);
    expect(needsPlanToMove(task("a", { status: "planned" }))).toBe(false);
  });

  it("names the current step until the work is in review", () => {
    const currentStep = { title: "Write it" } as TaskSummary["currentStep"];
    expect(shownStep(task("a", { status: "in_progress", currentStep }))).toBe("Write it");
    expect(shownStep(task("a", { status: "review", currentStep }))).toBeNull();
    expect(shownStep(task("a", { status: "planned" }))).toBeNull();
  });

  it("sums up an epic without what there is none of", () => {
    const byStatus = { backlog: 1, planned: 0, in_progress: 1, review: 0, done: 2 };
    expect(epicSummary({ total: 4, byStatus })).toBe("2 of 4 done · 1 in progress");
    expect(epicSummary({ total: 0, byStatus })).toBe("No tasks yet");
  });
});
