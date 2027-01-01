import type { BoardEvent, BoardSnapshot, TaskDetail, TaskSummary } from "@repo/contracts";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { applyBoardEvent } from "./boardReducer";
import { type AtOnce, atOnceOptions, patchServerCopy } from "./optimistic";
import { queryKeys } from "./queryKeys";
import { labelEditWrite, moveTaskWrite } from "./taskWrites";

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
