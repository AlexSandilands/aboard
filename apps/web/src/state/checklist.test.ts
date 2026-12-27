import type { ProjectChecklist, ProjectChecklistView } from "@repo/contracts";
import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import type { ChecklistEdit } from "~/components/settings/projects/projectChecklist.logic";
import { checklistActionOptions, checklistWrite, projectChecklistKey } from "./fleet";
import { atOnceOptions } from "./optimistic";

// The worker's files share their modules: one loaded before would keep the real module, or that file's mock of it.
vi.hoisted(() => vi.resetModules());
const api = vi.hoisted(() => vi.fn<(path: string, options: { body?: unknown; method: string }) => Promise<unknown>>());
vi.mock("~/lib/api", async (original) => ({ ...(await original<object>()), api }));

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const check = (id: string, accepted: boolean) => ({
  id,
  label: id,
  program: id,
  args: [],
  expect: { exitCode: 0, minVersion: null, stdoutMatches: null },
  fix: null,
  accepted,
});
const view = (enabled: boolean, ...checks: ReturnType<typeof check>[]) =>
  ({ checklist: { enabled, checks } as unknown as ProjectChecklist }) as ProjectChecklistView;

let sent: { body: unknown; answer: (view: ProjectChecklistView) => void; refuse: () => void }[];
beforeEach(() => {
  sent = [];
  api.mockImplementation(
    (_path, { body }) =>
      new Promise((answer, reject) => {
        sent.push({ body, answer, refuse: () => reject(new Error("no")) });
      }),
  );
});

it("builds each save from what the server has, so a refused edit isn't in the next one", async () => {
  const client = new QueryClient();
  const key = projectChecklistKey("p");
  client.setQueryData(key, view(true, check("node", false), check("pnpm", false)));
  const shown = () => {
    const list = client.getQueryData<ProjectChecklistView>(key)!.checklist!;
    return [list.enabled, ...list.checks.map((c) => `${c.id}${c.accepted ? " accepted" : ""}`)];
  };
  const options = atOnceOptions(client, { ...checklistWrite(client, "p"), failed: () => {} });
  const edit = (vars: ChecklistEdit) => void new MutationObserver(client, options).mutate(vars).catch(() => {});

  edit({ checks: (all) => all.map((c) => (c.id === "node" ? { ...c, accepted: true } : c)) });
  edit({ adds: true, checks: (all) => [...all, { ...check("git", true), id: "" }] });
  edit({ checks: (all) => all.filter((c) => c.id !== "pnpm") });
  edit({ enabled: false });
  expect(shown()).toEqual([false, "node accepted"]);
  await settle();
  sent[0]!.refuse();
  await settle();
  expect(shown()).toEqual([false, "node"]);
  const { id: _id, ...git } = check("git", true);
  expect(sent[1]!.body).toEqual({ enabled: true, checks: [check("node", false), check("pnpm", false), git] });
  sent[1]!.answer(view(true, check("node", false), check("pnpm", false), check("git", true)));
  await settle();
  // The new check, with the id it was given, is in the edits that were made before it was saved.
  expect(sent[2]!.body).toEqual({ enabled: true, checks: [check("node", false), check("git", true)] });
  sent[2]!.answer(view(true, check("node", false), check("git", true)));
  await settle();
  expect(sent[3]!.body).toEqual({ enabled: false, checks: [check("node", false), check("git", true)] });
  sent[3]!.answer(view(false, check("node", false), check("git", true)));
  await settle();
  expect(shown()).toEqual([false, "node", "git accepted"]);
});

it("keeps a check that was added when an older read of the list lands after it", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const queryKey = projectChecklistKey("p");
  client.setQueryData(queryKey, view(true, check("node", false)));
  const reads: ((view: ProjectChecklistView) => void)[] = [];
  const queryFn = () => new Promise<ProjectChecklistView>((answer) => reads.push(answer));
  const ids = () => client.getQueryData<ProjectChecklistView>(queryKey)!.checklist!.checks.map((c) => c.id);
  const options = atOnceOptions(client, { ...checklistWrite(client, "p"), failed: () => {} });
  const edit = (vars: ChecklistEdit) => void new MutationObserver(client, options).mutate(vars).catch(() => {});

  void client.fetchQuery({ queryKey, queryFn });
  edit({ adds: true, checks: (all) => [...all, { ...check("git", true), id: "" }] });
  await settle();
  sent[0]!.answer(view(true, check("node", false), check("git", true)));
  await settle();
  expect(ids()).toEqual(["node", "git"]);
  reads[0]!(view(true, check("node", false)));
  await settle();
  expect(ids()).toEqual(["node", "git"]);
  edit({ enabled: false });
  await settle();
  expect(sent[1]!.body).toEqual({ enabled: false, checks: [check("node", false), check("git", true)] });
});

it.each(["run", "generate"] as const)("reads the list after %s, whose own answer can be older", async (action) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const queryKey = projectChecklistKey("p");
  client.setQueryData(queryKey, view(true, check("node", false)));
  const reads: ((view: ProjectChecklistView) => void)[] = [];
  const queryFn = () => new Promise<ProjectChecklistView>((answer) => reads.push(answer));
  const stop = new QueryObserver(client, { queryKey, queryFn }).subscribe(() => {});
  const shown = () => {
    const { enabled, checks } = client.getQueryData<ProjectChecklistView>(queryKey)!.checklist!;
    return [enabled, ...checks.map((c) => c.id)];
  };
  const start = new MutationObserver(client, checklistActionOptions(client, "p", action));
  const options = atOnceOptions(client, { ...checklistWrite(client, "p"), failed: () => {} });

  void start.mutate();
  void new MutationObserver(client, options).mutate({
    adds: true,
    checks: (all) => [...all, { ...check("git", true), id: "" }],
  });
  await settle();
  const old = view(true, check("node", false));
  const saved = view(true, check("node", false), check("git", true));
  sent[1]!.answer(saved);
  await settle();
  expect(shown()).toEqual([true, "node", "git"]);
  expect(reads).toHaveLength(1);

  // The action's own answer is from before the edit. It isn't shown, and a new read takes over from the one under way.
  sent[0]!.answer(old);
  await settle();
  expect(shown()).toEqual([true, "node", "git"]);
  expect(reads).toHaveLength(2);
  reads[0]!(old);
  await settle();
  expect(shown()).toEqual([true, "node", "git"]);
  expect(start.getCurrentResult().isPending).toBe(true);

  reads[1]!(view(false, check("node", false), check("git", true)));
  await settle();
  expect(shown()).toEqual([false, "node", "git"]);
  expect(start.getCurrentResult().isSuccess).toBe(true);
  stop();
});
