import type { BoardSnapshot, Project, SailScopeEntry, TaskDetail, TaskSummary, WhereTarget } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { queryKeys } from "./queryKeys";
import {
  dismissedFlags,
  restoredFlags,
  sameSwitch,
  scopeEntryEdit,
  type ScopeEdit,
  scopeKeyOf,
  shownInTasks,
  shownProjectEdit,
  shownScopeEdits,
  taskEdit,
  withAllRead,
  withRead,
} from "./shownChanges.logic";

const NOW = "2026-12-27T12:00:00.000Z";

let numbers = 0;
const task = (id: string, extra: Partial<TaskSummary> = {}): TaskSummary =>
  ({
    id,
    number: ++numbers,
    projectId: "p",
    kind: "task",
    parent: null,
    title: id,
    status: "planned",
    archivedAt: null,
    labels: [],
    blockedBy: [],
    blocks: [],
    blocked: false,
    attention: [],
    dismissedAttention: [],
    sail: null,
    autoMerge: null,
    priority: false,
    manual: false,
    ...extra,
  }) as TaskSummary;

const findIn = (tasks: TaskSummary[]) => (id: string) => tasks.find((t) => t.id === id);
/** The tasks with an edit in them, by id. */
const edited = (tasks: TaskSummary[], input: Parameters<typeof taskEdit>[0]) => {
  const changes = taskEdit(input, findIn(tasks), NOW);
  return Object.fromEntries(tasks.map((t) => [t.id, changes.get(t.id)?.(t) ?? t]));
};

describe("a task's edit", () => {
  it("sets what it names and nothing else", () => {
    const a = task("a", { title: "Old", labels: ["ui"] });
    expect(edited([a], { id: "a", priority: true, labels: ["web", "bug"] }).a).toEqual({
      ...a,
      priority: true,
      labels: ["bug", "web"],
    });
  });

  it("takes Sail's flags off a task that becomes one for a person", () => {
    const { a } = edited([task("a", { sail: true, autoMerge: true })], { id: "a", manual: true });
    expect([a!.manual, a!.sail, a!.autoMerge]).toEqual([true, null, null]);
  });

  it("changes both ends of a blocker, and locks the card", () => {
    const tasks = [task("a"), task("b")];
    const { a, b } = edited(tasks, { id: "a", addBlockedBy: ["b"] });
    expect([a!.blockedBy.map((r) => r.id), a!.blocked, b!.blocks.map((r) => r.id)]).toEqual([["b"], true, ["a"]]);
    const freed = edited([a!, b!], { id: "a", removeBlockedBy: ["b"] });
    expect([freed.a!.blockedBy, freed.a!.blocked, freed.b!.blocks]).toEqual([[], false, []]);
  });

  it("puts it in an epic, and takes it out as it moves to another project", () => {
    const tasks = [task("a"), task("e", { kind: "epic", title: "Epic" })];
    const { a } = edited(tasks, { id: "a", epicId: "e" });
    expect(a!.parent).toMatchObject({ id: "e", title: "Epic" });
    expect(edited([a!], { id: "a", projectId: "q" }).a).toMatchObject({ projectId: "q", parent: null });
  });

  it("leaves moving or archiving an epic to the server, which can refuse it", () => {
    const epic = task("e", { kind: "epic" });
    expect(edited([epic], { id: "e", projectId: "q", archived: true }).e).toEqual(epic);
  });

  it("makes no difference the second time, so an answer that has it is known for one", () => {
    const tasks = [task("a"), task("b")];
    const input = { id: "a", title: "New", addBlockedBy: ["b"], archived: true };
    const once = edited(tasks, input);
    const changes = taskEdit(input, findIn(tasks), "2026-12-27T13:00:00.000Z");
    expect(changes.get("a")!(once.a!)).toEqual(once.a);
    expect(changes.get("b")!(once.b!)).toEqual(once.b);
  });
});

it("shows a task's change on the board, in its panel and in its epic's", () => {
  const a = task("a", { parent: { id: "e", number: 9, title: "Epic" } });
  const find = findIn([a]);
  const shows = shownInTasks(taskEdit({ id: "a", title: "New" }, find, NOW), find);
  const keyed = (key: readonly unknown[]) => shows.find((s) => JSON.stringify(s.queryKey) === JSON.stringify(key))!;
  const board = keyed(queryKeys.board).change({ tasks: [a] }) as BoardSnapshot;
  expect(board.tasks[0]!.title).toBe("New");
  const panel = keyed(queryKeys.task("a")).change({ ...a, children: [] }) as TaskDetail;
  expect(panel.title).toBe("New");
  const epic = keyed(queryKeys.task("e")).change({ ...task("e"), children: [a] }) as TaskDetail;
  expect(epic.children[0]!.title).toBe("New");
});

it("takes an archived task off the board, and a restored one out of the archive", () => {
  const a = task("a");
  const change = (archived: boolean, key: readonly unknown[], data: unknown) =>
    shownInTasks(taskEdit({ id: "a", archived }, findIn([a]), NOW), findIn([a]))
      .find((s) => JSON.stringify(s.queryKey) === JSON.stringify(key))!
      .change(data);
  expect(change(true, queryKeys.board, { tasks: [a] })).toEqual({ tasks: [] });
  expect(change(false, queryKeys.archivedTasks, [{ ...a, archivedAt: NOW }])).toEqual([]);
});

it("dismisses one flag or all of them, and puts them back", () => {
  const flags = [
    { key: "x", kind: "sail", severity: "warning", message: "X" },
    { key: "y", kind: "sail", severity: "warning", message: "Y" },
  ] as TaskSummary["attention"];
  const a = task("a", { attention: flags });
  const keys = (t: TaskSummary) => [t.attention.map((f) => f.key), t.dismissedAttention.map((f) => f.key)];
  const one = dismissedFlags("x", "you", NOW)(a);
  expect(keys(one)).toEqual([["y"], ["x"]]);
  expect(dismissedFlags("x", "you", NOW)(one)).toBe(one);
  const all = dismissedFlags(undefined, "you", NOW)(one);
  expect(keys(all)).toEqual([[], ["x", "y"]]);
  expect(restoredFlags(undefined)(all).attention.toSorted((p, q) => p.key.localeCompare(q.key))).toEqual(flags);
});

it("shows a project's own settings, not what the server can refuse", () => {
  const project = { id: "p", title: "Old", collapsed: false, repository: null } as Project;
  const [shown] = shownProjectEdit({ id: "p", title: "New", repository: "github.com/a/b" });
  expect((shown!.change({ projects: [project] }) as BoardSnapshot).projects).toEqual([{ ...project, title: "New" }]);
});

describe("an automation's switch and settings", () => {
  const entry = {
    automation: "x",
    mode: "inherit",
    enabled: false,
    preview: false,
    config: { model: "own", limit: 3 },
    effectiveConfig: { model: "own", limit: 3, other: 1 },
  } as unknown as SailScopeEntry;
  const above = { enabled: false, preview: false, source: "default" as const, effectiveConfig: { model: "above" } };

  it("turns it on, in Preview and off", () => {
    const mode = (m: "on" | "preview" | "off") => {
      const { enabled, preview } = scopeEntryEdit(entry, "board", { mode: m }, above);
      return [enabled, preview];
    };
    expect([mode("on"), mode("preview"), mode("off")]).toEqual([
      [true, false],
      [true, true],
      [false, false],
    ]);
  });

  it("goes back to the setting above when its own is taken off", () => {
    const next = scopeEntryEdit(entry, "board", { config: () => ({}) }, above);
    expect(next.config).toEqual({});
    expect(next.effectiveConfig).toEqual({ model: "above", other: 1 });
  });

  describe("in the scopes below", () => {
    const board = { kind: "board" } as const;
    const follows = { kind: "project", id: "follows" } as const;
    const own = { kind: "project", id: "own" } as const;
    const epic = { kind: "epic", id: "e", projectId: "own" } as const;
    const at = (source: SailScopeEntry["source"], mode: SailScopeEntry["mode"], config = {}): SailScopeEntry => ({
      automation: "x",
      mode,
      config,
      lastOnMode: null,
      enabled: source !== "default",
      preview: false,
      source,
      effectiveConfig: { days: 1, ...config },
    });
    /** Each scope after the edits, as the cache would show it. */
    const after = (scopes: Array<[WhereTarget, SailScopeEntry]>, edits: ScopeEdit[]) => {
      const read = (t: WhereTarget) =>
        scopes
          .filter(([s]) => s === t || (s.kind === t.kind && "id" in s && "id" in t && s.id === t.id))
          .map(([, e]) => e);
      const shows = shownScopeEdits(
        "x",
        edits,
        scopes.map(([t]) => t).filter((t) => t.kind !== "board"),
        read,
        { days: 1 },
      );
      return scopes.map(([t, e]) => {
        const key = JSON.stringify(scopeKeyOf(t));
        const mine = shows.filter((s) => JSON.stringify(s.queryKey) === key);
        return (mine.reduce<unknown>((d, s) => s.change(d), [e]) as SailScopeEntry[])[0]!;
      });
    };

    it("switches it off where nothing else has it on", () => {
      const scopes: Array<[WhereTarget, SailScopeEntry]> = [
        [board, at("board", "on")],
        [follows, at("board", "inherit")],
        [own, at("project", "on")],
        [epic, at("project", "inherit")],
      ];
      expect(after(scopes, [{ target: board, mode: "inherit" }]).map((e) => e.enabled)).toEqual([
        false,
        false,
        true,
        true,
      ]);
    });

    it("shows several made together, each on top of the one before", () => {
      const scopes: Array<[WhereTarget, SailScopeEntry]> = [
        [board, at("default", "inherit")],
        [own, at("project", "off")],
        [epic, at("project", "inherit")],
      ];
      const edits: ScopeEdit[] = [
        { target: board, mode: "on" },
        { target: own, mode: "inherit" },
      ];
      const shown = after(scopes, edits);
      expect(shown.map((e) => [e.enabled, e.source])).toEqual([
        [true, "board"],
        [true, "board"],
        [true, "board"],
      ]);
    });

    it("changes a setting only where no nearer scope has its own", () => {
      const scopes: Array<[WhereTarget, SailScopeEntry]> = [
        [board, at("board", "on")],
        [follows, at("board", "inherit")],
        [own, at("project", "on", { days: 5 })],
        [epic, { ...at("project", "inherit"), effectiveConfig: { days: 5 } }],
      ];
      const set = after(scopes, [{ target: board, config: () => ({ days: 9 }) }]);
      expect(set.map((e) => e.effectiveConfig.days)).toEqual([9, 9, 5, 5]);
    });
  });

  it("knows a switch that is where it was set", () => {
    const rows = [{ automation: "x", scopeKind: "project", scopeId: "p", mode: "on" }] as Parameters<
      typeof sameSwitch
    >[0];
    expect(sameSwitch(rows, "x", { kind: "project", id: "p" }, "on")).toBe(true);
    expect(sameSwitch(rows, "x", { kind: "board" }, "inherit")).toBe(true);
    expect(sameSwitch(rows, "x", { kind: "board" }, "off")).toBe(false);
  });
});

it("counts only what was unread as read", () => {
  const list = {
    items: [
      { id: "1", readAt: null },
      { id: "2", readAt: "before" },
    ],
    unread: 1,
  } as Parameters<typeof withRead>[0];
  const read = withRead(list, new Set(["1", "2"]), NOW);
  expect(read).toEqual({
    items: [
      { id: "1", readAt: NOW },
      { id: "2", readAt: "before" },
    ],
    unread: 0,
  });
  expect(withRead(read, new Set(["1"]), NOW)).toBe(read);
});

it("reads the whole inbox, with more in it than the list holds, and leaves what comes after", () => {
  const item = (id: string, createdAt: string, readAt: string | null = null) => ({ id, createdAt, readAt });
  const inbox = (unread: number, ...items: ReturnType<typeof item>[]) =>
    ({ items, unread }) as unknown as Parameters<typeof withAllRead>[0];
  const atClick = inbox(140, item("2", "2026-12-27T11:00:00.000Z"), item("1", "2026-12-27T10:00:00.000Z"));
  const read = withAllRead(atClick, atClick, NOW);
  expect(read.unread).toBe(0);
  expect(read.items.every((n) => n.readAt === NOW)).toBe(true);
  expect(withAllRead(read, atClick, NOW)).toEqual(read);
  // One that arrives while it is saved counts, and one from further down that shows now doesn't.
  const later = inbox(
    141,
    item("3", "2026-12-27T11:30:00.000Z"),
    ...atClick.items,
    item("0", "2026-12-27T09:00:00.000Z"),
  );
  expect(withAllRead(later, atClick, NOW)).toEqual({
    items: [
      item("3", "2026-12-27T11:30:00.000Z"),
      item("2", "2026-12-27T11:00:00.000Z", NOW),
      item("1", "2026-12-27T10:00:00.000Z", NOW),
      item("0", "2026-12-27T09:00:00.000Z", NOW),
    ],
    unread: 1,
  });
});
