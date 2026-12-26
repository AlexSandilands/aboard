import type { SailConfig, SailScopeEntry } from "@repo/contracts";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { type PeopleEdit, peopleBoardWrite, peopleRowWrite } from "~/components/sail/reviewPrs.logic";
import { changedReviewers, type ReviewersChange } from "~/components/sail/reviewers.logic";
import { type AtOnce, atOnceOptions } from "./optimistic";
import { queryKeys } from "./queryKeys";
import { scopeWrite, whereWrite } from "./scopeWrites";

const api = vi.hoisted(() => vi.fn<(path: string, options?: { body: unknown }) => Promise<unknown>>());
vi.mock("~/lib/api", async (original) => ({ ...(await original<object>()), api }));

/** What was sent, each to be answered by the test. */
let sent: {
  path: string;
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
const shown = (projectId: string | null) =>
  client.getQueryData<SailScopeEntry[]>(queryKeys.sailScope(projectId))![0]!.effectiveConfig;

beforeEach(() => {
  sent = [];
  api.mockReset();
  api.mockImplementation(
    (path, options) =>
      new Promise((answer, reject) => {
        const { config } = (options?.body ?? {}) as { config?: unknown };
        sent.push({
          path,
          config,
          answer: (saved, ...others) => answer([...entries(saved), ...others]),
          refuse: () => reject(new Error("no")),
        });
      }),
  );
  client = new QueryClient();
});

it("doesn't save a refused person with the next one, on the board's list", async () => {
  client.setQueryData(queryKeys.sailScope(null), entries({ days: 1, otherAuthors: "alice" }));
  const edit = make(whereWrite(client, "x"));
  const people = (change: PeopleEdit) => edit([peopleBoardWrite(change)]);
  people({ add: ["refused"] });
  people({ add: ["bob"] });
  people({ remove: "alice" });
  expect(shown(null).otherAuthors).toBe("refused, bob");
  await settle();
  sent[0]!.refuse();
  await settle();
  expect(shown(null).otherAuthors).toBe("bob");
  expect(sent[1]!.config).toEqual({ days: 1, otherAuthors: "alice, bob" });
  sent[1]!.answer({ days: 1, otherAuthors: "alice, bob" });
  await settle();
  expect(sent[2]!.config).toEqual({ days: 1, otherAuthors: "bob" });
});

it("starts a project's list from the people the board really has", async () => {
  client.setQueryData(queryKeys.sailScope(null), entries({ otherAuthors: "alice" }));
  client.setQueryData(queryKeys.sailScope("p"), entries({}, { otherAuthors: "alice" }));
  const edit = make(whereWrite(client, "x"));
  edit([peopleBoardWrite({ add: ["bob"] })]);
  // The same as the board's while that one shows, so this would follow it.
  edit([peopleRowWrite("p", { add: ["bob"] })]);
  edit([peopleRowWrite("p", { remove: "alice" })]);
  expect(shown("p").otherAuthors).toBe("bob");
  await settle();
  sent[0]!.refuse();
  await settle();
  expect(sent[1]!.config).toEqual({ otherAuthors: "alice, bob" });
  sent[1]!.answer({ otherAuthors: "alice, bob" });
  await settle();
  expect(sent[2]!.config).toEqual({ otherAuthors: "bob" });
});

it("doesn't save a refused reviewer with the next change to them", async () => {
  const field = { key: "reviewers", modelKey: "model", max: 5 };
  const slot = (id: string, rounds: number | null = null) => ({ id, model: "inherit", rounds });
  client.setQueryData(queryKeys.sailScope(null), entries({ reviewers: [slot("a"), slot("b"), slot("c")] }));
  const save = make(scopeWrite(client, { kind: "board" }));
  const change = (reviewers: ReviewersChange) =>
    save({
      automation: "x",
      config: (own, above) => ({ ...own, reviewers: changedReviewers({ ...above, ...own }, field, reviewers) }),
    });
  change({ kind: "add", id: "refused", model: "inherit" });
  change({ kind: "rounds", id: "b", rounds: 2 });
  change({ kind: "move", id: "c", overId: "a" });
  expect(shown(null).reviewers).toEqual([slot("c"), slot("a"), slot("b", 2), slot("refused")]);
  await settle();
  sent[0]!.refuse();
  await settle();
  expect(sent[1]!.config).toEqual({ reviewers: [slot("a"), slot("b", 2), slot("c")] });
  sent[1]!.answer({ reviewers: [slot("a"), slot("b", 2), slot("c")] });
  await settle();
  const moved = [slot("c"), slot("a"), slot("b", 2)];
  expect(sent[2]!.config).toEqual({ reviewers: moved });
  // A read answered after the server had it: the row isn't moved again.
  client.setQueryData(queryKeys.sailScope(null), entries({ reviewers: moved }));
  expect(shown(null).reviewers).toEqual(moved);
});

it("takes only its own automation's entry from the answer", async () => {
  const [x] = entries({ days: 1 });
  client.setQueryData(queryKeys.sailScope(null), [x, { ...x, automation: "y", config: { newer: true } }]);
  make(whereWrite(client, "x"))([{ target: { kind: "board" }, config: { days: 2 } }]);
  await settle();
  sent[0]!.answer({ days: 2 }, { ...x, automation: "y", config: {} } as SailScopeEntry);
  await settle();
  const known = client.getQueryData<SailScopeEntry[]>(queryKeys.sailScope(null))!;
  expect(known.map((e) => e.config)).toEqual([{ days: 2 }, { newer: true }]);
});

it("reads a scope that isn't loaded before it replaces its config", async () => {
  make(whereWrite(client, "x"))([{ target: { kind: "project", id: "p" }, config: { days: 2 } }]);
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
  edit([
    { target: { kind: "board" }, config: { days: 2 } },
    { target: { kind: "project", id: "p" }, config: { days: 3 } },
  ]);
  edit([{ target: { kind: "board" }, config: { budget: 5 } }]);
  await settle();
  sent[0]!.answer({ days: 2 });
  await settle();
  sent[1]!.refuse();
  await settle();
  expect(sent[2]!.config).toEqual({ days: 2, budget: 5 });
});
