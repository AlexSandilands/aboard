import type { BoardEvent, BoardSnapshot, TaskDetail, TaskStatus, TaskSummary } from "@repo/contracts";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { applyBoardEvent } from "./boardReducer";
import { type AtOnce, atOnceOptions, patchServerCopy } from "./optimistic";
import { queryKeys } from "./queryKeys";
import { labelEditWrite, moveTaskWrite, prReviewersEditWrite, readPicksAfter } from "./taskWrites";

// The worker's files share their modules: one loaded before would keep the real module, or that file's mock of it.
vi.hoisted(() => vi.resetModules());
const api = vi.hoisted(() => vi.fn<(path: string, options?: { body: unknown }) => Promise<unknown>>());
vi.mock("~/lib/api", async (original) => ({ ...(await original<object>()), api }));
vi.mock("~/components/board/cardMotion", () => ({ snapshotCardRects: () => {} }));

const task = (id: string, values: Partial<TaskSummary> = {}): TaskSummary =>
  ({
    id,
    projectId: "p",
    kind: "task",
    parent: null,
    status: "backlog",
    position: "a0",
    labels: [],
    archivedAt: null,
    resolution: null,
    resolvedBy: null,
    updatedAt: "then",
    statusChangedAt: "then",
    ...values,
  }) as TaskSummary;

/** What was sent, each to be answered by the test. */
let sent: { path: string; body: unknown; answer: (result: unknown) => void; refuse: () => void }[];
let client: QueryClient;
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const make = <Vars, Result>(write: Omit<AtOnce<Vars, Result>, "failed">) => {
  const options = atOnceOptions(client, { ...write, failed: () => {} });
  return (vars: Vars) => void new MutationObserver(client, options).mutate(vars).catch(() => {});
};
const heard = (event: BoardEvent) =>
  patchServerCopy<BoardSnapshot>(client, queryKeys.board, (board) => applyBoardEvent(board, event));
const onBoard = (id: string) => client.getQueryData<BoardSnapshot>(queryKeys.board)?.tasks.find((t) => t.id === id);
const column = (status: TaskStatus) =>
  client
    .getQueryData<BoardSnapshot>(queryKeys.board)!
    .tasks.filter((t) => t.status === status)
    .sort((a, b) => (a.position < b.position ? -1 : 1))
    .map((t) => t.id);

beforeEach(() => {
  sent = [];
  api.mockReset();
  api.mockImplementation(
    (path, options) =>
      new Promise((answer, reject) => {
        sent.push({ path, body: options?.body, answer, refuse: () => reject(new Error("no")) });
      }),
  );
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(queryKeys.board, {
    projects: [],
    tasks: [task("a"), task("b", { position: "a1" }), task("c", { status: "planned" })],
  });
});

it("moves a card inside mutate, next to the one it was dropped on, in its panel too", () => {
  client.setQueryData(queryKeys.task("a"), { ...task("a"), children: [] });
  make(moveTaskWrite(client))({ id: "a", status: "planned", beforeId: "c" });
  expect(column("planned")).toEqual(["a", "c"]);
  expect(client.getQueryData<TaskDetail>(queryKeys.task("a"))?.status).toBe("planned");
});

it("sends two moves of a card in order, and ends where the second one put it", async () => {
  const move = make(moveTaskWrite(client));
  move({ id: "a", status: "planned" });
  move({ id: "a", status: "in_progress" });
  await settle();
  expect(sent.map((s) => s.body)).toEqual([{ status: "planned" }]);
  const planned = task("a", { status: "planned", position: "a7", updatedAt: "server" });
  heard({ type: "task.upserted", task: planned });
  sent[0]!.answer(planned);
  await settle();
  expect(onBoard("a")?.status).toBe("in_progress");
  expect(sent.map((s) => s.body)).toEqual([{ status: "planned" }, { status: "in_progress" }]);
  // Refused, it goes back to where the first one put it, not to where it was at the start.
  sent[1]!.refuse();
  await settle();
  expect(onBoard("a")).toEqual(planned);
});

it("puts a refused move back, with what else was heard of the task meanwhile", async () => {
  make(moveTaskWrite(client))({ id: "a", status: "planned" });
  await settle();
  heard({ type: "task.upserted", task: task("a", { title: "renamed" }) });
  heard({ type: "task.upserted", task: task("d") });
  expect(onBoard("a")).toMatchObject({ status: "planned", title: "renamed" });
  sent[0]!.refuse();
  await settle();
  expect(onBoard("a")).toEqual(task("a", { title: "renamed" }));
  expect(onBoard("d")).toBeDefined();
});

it("takes the place the server gave it, without reading the board again", async () => {
  make(moveTaskWrite(client))({ id: "a", status: "planned" });
  await settle();
  const placed = task("a", { status: "planned", position: "b9", updatedAt: "server", statusChangedAt: "server" });
  heard({ type: "task.upserted", task: placed });
  sent[0]!.answer(placed);
  await settle();
  expect(onBoard("a")).toEqual(placed);
  expect(client.getQueryState(queryKeys.board)?.isInvalidated).toBe(false);
});

it("reads where a card would go again once the server has it in Planned", async () => {
  client.setQueryData(queryKeys.plannedPicks, {});
  const stale = () => client.getQueryState(queryKeys.plannedPicks)?.isInvalidated;
  const move = make(moveTaskWrite(client));
  move({ id: "a", status: "planned" });
  await settle();
  // Its card asked as the move showed, and was answered without it.
  expect(stale()).toBe(false);
  sent[0]!.answer(task("a", { status: "planned" }));
  await settle();
  expect(stale()).toBe(true);
});

it("reads the picks again after an edit that can have the board pick, and after no other", async () => {
  const readAfter = async (changed: Parameters<typeof readPicksAfter>[1]) => {
    client = new QueryClient();
    client.setQueryData(queryKeys.plannedPicks, {});
    readPicksAfter(client, changed);
    await settle();
    return client.getQueryState(queryKeys.plannedPicks)?.isInvalidated;
  };
  expect(await readAfter({ projectId: "q" })).toBe(true);
  expect(await readAfter({ manual: false })).toBe(true);
  expect(await readAfter({ projectId: undefined, manual: undefined })).toBe(false);
  expect(await readAfter({ status: "review" })).toBe(false);
});

it("takes the resolution off a closed task that is moved back, unless that is refused", async () => {
  const done = task("a", { status: "done", resolution: "wont_do" });
  heard({ type: "task.upserted", task: done });
  const move = make(moveTaskWrite(client));
  move({ id: "a", status: "backlog" });
  expect(onBoard("a")).toMatchObject({ status: "backlog", resolution: null });
  await settle();
  sent[0]!.refuse();
  await settle();
  expect(onBoard("a")).toEqual(done);
});

it("changes an archived task's status at once in its list and its panel", () => {
  const archived = task("z", { archivedAt: "then" });
  client.setQueryData(queryKeys.archivedTasks, [archived]);
  client.setQueryData(queryKeys.task("z"), { ...archived, children: [] });
  make(moveTaskWrite(client))({ id: "z", status: "done" });
  expect(client.getQueryData<TaskSummary[]>(queryKeys.archivedTasks)?.[0]?.status).toBe("done");
  expect(client.getQueryData<TaskDetail>(queryKeys.task("z"))?.status).toBe("done");
  expect(onBoard("z")).toBeUndefined();
});

it("doesn't send a refused label again with the next one", async () => {
  heard({ type: "task.upserted", task: task("a", { labels: ["bug"] }) });
  const edit = make(labelEditWrite(client));
  edit({ id: "a", add: "refused" });
  edit({ id: "a", add: "api" });
  edit({ id: "a", remove: "bug" });
  expect(onBoard("a")?.labels).toEqual(["api", "refused"]);
  await settle();
  sent[0]!.refuse();
  await settle();
  expect(onBoard("a")?.labels).toEqual(["api"]);
  expect(sent[1]!.body).toEqual({ labels: ["api", "bug"] });
  sent[1]!.answer(null);
  await settle();
  expect(sent[2]!.body).toEqual({ labels: ["api"] });
  // One that somebody else added stays in what is shown.
  heard({ type: "task.upserted", task: task("a", { labels: ["api", "bug", "theirs"] }) });
  expect(onBoard("a")?.labels).toEqual(["api", "theirs"]);
});

it("reads an archived task for the save, as its list and its panel can each be old", async () => {
  const archived = task("z", { archivedAt: "then", labels: ["bug"] });
  client.setQueryData(queryKeys.archivedTasks, [archived]);
  client.setQueryData(queryKeys.task("z"), { ...archived, labels: ["bug", "theirs"], children: [] });
  make(labelEditWrite(client))({ id: "z", add: "api" });
  expect(client.getQueryData<TaskDetail>(queryKeys.task("z"))?.labels).toEqual(["api", "bug", "theirs"]);
  await settle();
  expect(sent.map((s) => [s.path, s.body])).toEqual([["/api/tasks/z", undefined]]);
  sent[0]!.answer(task("z", { archivedAt: "then", labels: ["bug", "newer", "theirs"] }));
  await settle();
  expect(sent[1]!.body).toEqual({ labels: ["api", "bug", "newer", "theirs"] });
});

it("saves no labels for a task it can't read", async () => {
  client.setQueryData(queryKeys.task("z"), { ...task("z", { labels: ["bug"] }), children: [] });
  make(labelEditWrite(client))({ id: "z", add: "api" });
  await settle();
  sent[0]!.refuse();
  await settle();
  expect(sent).toHaveLength(1);
  expect(client.getQueryData<TaskDetail>(queryKeys.task("z"))?.labels).toEqual(["bug"]);
});

it("doesn't save a refused reviewer with the next change to them, nor takes two off for one", async () => {
  const [opus, sol, luna] = ["opus", "sol", "luna"].map((model) => ({ provider: "codex", model }) as const);
  const reviewers = () => (onBoard("a")!.prReviewers as { models: unknown[] }).models;
  heard({ type: "task.upserted", task: task("a", { prReviewers: { models: [opus!, sol!, sol!] } }) });
  const edit = make(prReviewersEditWrite(client));
  edit({ id: "a", change: { kind: "add", model: luna! } });
  edit({ id: "a", change: { kind: "remove", index: 1 } });
  expect(reviewers()).toEqual([opus, sol, luna]);
  await settle();
  sent[0]!.refuse();
  await settle();
  expect(sent[1]!.body).toEqual({ prReviewers: { models: [opus, sol] } });
  // The event can come before the answer, with the change in it already.
  const saved = task("a", { prReviewers: { models: [opus!, sol!] } });
  heard({ type: "task.upserted", task: saved });
  expect(reviewers()).toEqual([opus, sol]);
  sent[1]!.answer(saved);
  await settle();
  expect(reviewers()).toEqual([opus, sol]);
});

it.each([
  ["taken off", { kind: "remove", index: 0 }, ["sol"], ["sol"]],
  ["changed again", { kind: "set", index: 0, model: "inherit" }, ["inherit", "sol"], ["inherit", "sol"]],
] as const)("changes the reviewer it was made to after a refused model made two alike: %s", async (...row) => {
  const [, second, shownThen, saved] = row;
  const named = (model: string) => (model === "inherit" ? model : { provider: "codex" as const, model });
  const value = (names: readonly string[]) => ({ models: names.map(named) });
  heard({ type: "task.upserted", task: task("a", { prReviewers: value(["opus", "sol"]) }) });
  const edit = make(prReviewersEditWrite(client));
  edit({ id: "a", change: { kind: "set", index: 0, model: named("sol") } });
  edit({ id: "a", change: second });
  edit({ id: "a", change: { kind: "add", model: named("luna") } });
  expect(onBoard("a")!.prReviewers).toEqual(value([...shownThen, "luna"]));
  await settle();
  sent[0]!.refuse();
  await settle();
  expect(sent[1]!.body).toEqual({ prReviewers: value(saved) });
  expect(onBoard("a")!.prReviewers).toEqual(value([...saved, "luna"]));
  sent[1]!.answer(null);
  await settle();
  expect(sent[2]!.body).toEqual({ prReviewers: value([...saved, "luna"]) });
});
