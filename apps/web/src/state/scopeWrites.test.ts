import {
  type SailConfig,
  type SailMode,
  type SailModeRow,
  type SailScopeEntry,
  whereInput,
  whereOnEverywhere,
  whereProject,
} from "@repo/contracts";
import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import {
  boardSourceOn,
  reviewPrsScopes,
  type ReviewPrsScopes,
  type ReviewPrsWrite,
  sourceHeaderWrites,
  sourceOn,
  sourceRowWrites,
} from "~/components/sail/reviewPrs.logic";
import { type AtOnce, atOnceOptions, type ReadBefore } from "./optimistic";
import { queryKeys } from "./queryKeys";
import { whereWrite } from "./scopeWrites";

// The worker's files share their modules: one loaded before would keep the real module, or that file's mock of it.
vi.hoisted(() => vi.resetModules());
const api = vi.hoisted(() => vi.fn<(path: string, options?: { body: unknown }) => Promise<unknown>>());
vi.mock("~/lib/api", async (original) => ({ ...(await original<object>()), api }));

/** What was sent, each to be answered by the test. */
let sent: {
  path: string;
  mode: unknown;
  config: unknown;
  answer: (config: SailConfig, ...others: SailScopeEntry[]) => void;
  refuse: () => void;
}[];
let client: QueryClient;
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const make = <Vars, Result>(write: Omit<AtOnce<Vars, Result>, "failed">) => {
  const options = atOnceOptions(client, { ...write, failed: () => {} });
  return (vars: Vars) => void new MutationObserver(client, options).mutate(vars).catch(() => {});
};
const entries = (config: SailConfig, above: SailConfig = {}) =>
  [
    { automation: "x", mode: "inherit", config, source: "board", effectiveConfig: { ...above, ...config } },
  ] as SailScopeEntry[];

beforeEach(() => {
  sent = [];
  api.mockReset();
  api.mockImplementation(
    (path, options) =>
      new Promise((answer, reject) => {
        const { mode, config } = (options?.body ?? {}) as { mode?: unknown; config?: unknown };
        sent.push({
          path,
          mode,
          config,
          answer: (saved, ...others) => answer([...entries(saved), ...others]),
          refuse: () => reject(new Error("no")),
        });
      }),
  );
  client = new QueryClient();
});

it("reads a scope that isn't loaded before it replaces its config", async () => {
  make(whereWrite(client, "x"))(() => [{ target: { kind: "project", id: "p" }, config: { days: 2 } }]);
  await settle();
  expect(sent.map((s) => s.path)).toEqual(["/api/sail/projects/p"]);
  sent[0]!.answer({ budget: 5 });
  await settle();
  expect(sent[1]).toMatchObject({ path: "/api/sail/projects/p/x", config: { budget: 5, days: 2 } });
});

it("keeps what an edit of several scopes saved before one was refused", async () => {
  client.setQueryData(queryKeys.sailScope(null), entries({}));
  client.setQueryData(queryKeys.sailScope("p"), entries({}));
  const edit = make(whereWrite(client, "x"));
  edit(() => [
    { target: { kind: "board" }, config: { days: 2 } },
    { target: { kind: "project", id: "p" }, config: { days: 3 } },
  ]);
  edit(() => [{ target: { kind: "board" }, config: { budget: 5 } }]);
  await settle();
  sent[0]!.answer({ days: 2 });
  await settle();
  sent[1]!.refuse();
  await settle();
  expect(sent[2]!.config).toEqual({ days: 2, budget: 5 });
});

/** The switches and settings of Review PRs, with an edit made to them as the page does. */
const reviewPrs = (board: SailConfig, project: SailConfig, modes: Partial<Record<"board" | "p", SailMode>>) => {
  client.setQueryData(queryKeys.sailScope(null), entries(board));
  client.setQueryData(queryKeys.sailScope("p"), entries(project, board));
  const row = (id: "board" | "p") => ({
    automation: "x",
    scopeKind: id === "board" ? "board" : "project",
    scopeId: id === "board" ? null : id,
    mode: modes[id] ?? "inherit",
  });
  client.setQueryData(queryKeys.sailModes, [row("board"), row("p")]);
  const save = make(whereWrite(client, "x"));
  const at = (read: ReadBefore) =>
    reviewPrsScopes(
      { key: "x", defaults: {} },
      whereInput(read<SailModeRow[]>(queryKeys.sailModes)!, "x", [{ id: "p", title: "P" }], []),
      (id) => read<SailScopeEntry[]>(queryKeys.sailScope(id)),
    )!;
  return {
    edit: (change: (now: ReviewPrsScopes) => ReviewPrsWrite[]) => save((read) => change(at(read))),
    now: () => at((key) => client.getQueryData(key)),
  };
};

it("switches a source for every project without one that was refused", async () => {
  const { edit, now } = reviewPrs({}, {}, { board: "on" });
  edit((at) => sourceHeaderWrites(at, "otherPrs", true));
  edit((at) => sourceHeaderWrites(at, "ownPrs", false));
  expect([boardSourceOn(now(), "ownPrs"), boardSourceOn(now(), "otherPrs")]).toEqual([false, true]);
  await settle();
  expect(sent[0]!.config).toEqual({ otherPrs: true });
  sent[0]!.refuse();
  await settle();
  // Nothing is left on, so the board goes off.
  expect([boardSourceOn(now(), "ownPrs"), boardSourceOn(now(), "otherPrs")]).toEqual([false, false]);
  expect(sent[1]).toMatchObject({ mode: "inherit", config: {} });
});

it("measures a project's switch against the board as it is, not as a refused change had it", async () => {
  const { edit, now } = reviewPrs({}, {}, {});
  edit((at) => sourceHeaderWrites(at, "ownPrs", true));
  // Under a board that is on this project would only have to follow it.
  edit((at) => sourceRowWrites(at, "p", "ownPrs", true));
  await settle();
  sent[0]!.refuse();
  await settle();
  expect(sent[1]).toMatchObject({ path: "/api/sail/projects/p/x", mode: "on" });
  expect([boardSourceOn(now(), "ownPrs"), sourceOn(now(), "p", "ownPrs")]).toEqual([false, true]);
});

it.each(["after it is refused", "before that"])(
  "starts the next switch from the part of one that was saved, with an older read landing %s",
  async (when) => {
    const row = (id: string | null, mode: SailMode) =>
      ({ automation: "x", scopeKind: id === null ? "board" : "project", scopeId: id, mode }) as SailModeRow;
    const before = [row("off", "off")];
    client.setQueryData(queryKeys.sailModes, before);
    for (const id of [null, "off", "follows"]) client.setQueryData(queryKeys.sailScope(id), entries({}));
    const reads: ((rows: SailModeRow[]) => void)[] = [];
    const queryFn = () => new Promise<SailModeRow[]>((answer) => reads.push(answer));
    const stop = new QueryObserver(client, {
      queryKey: queryKeys.sailModes,
      queryFn,
      staleTime: Infinity,
      retry: false,
    }).subscribe(() => {});
    void client.invalidateQueries({ queryKey: queryKeys.sailModes, exact: true });
    expect(reads).toHaveLength(1);

    const projects = ["off", "follows"].map((id) => ({ id, title: id }));
    const inputOf = (read: ReadBefore) => whereInput(read<SailModeRow[]>(queryKeys.sailModes)!, "x", projects, []);
    const save = make(whereWrite(client, "x"));
    save((read) => whereOnEverywhere(inputOf(read)));
    save((read) => whereProject(inputOf(read), "follows", false));
    await settle();
    expect(sent.map((s) => [s.path, s.mode])).toEqual([["/api/sail/board/x", "on"]]);
    sent[0]!.answer({});
    await settle();
    expect(sent[1]).toMatchObject({ path: "/api/sail/projects/off/x", mode: "inherit" });
    // From before the board was on.
    if (when === "before that") reads[0]!(before);
    await settle();
    sent[1]!.refuse();
    await settle();
    if (when !== "before that") reads[0]!(before);
    await settle();

    expect(sent[2]).toMatchObject({ path: "/api/sail/projects/follows/x", mode: "off" });
    const now = inputOf((key) => client.getQueryData(key));
    expect([now.board, ...now.projects.map((p) => p.mode)]).toEqual(["on", "off", "off"]);
    stop();
  },
);
