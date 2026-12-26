import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import {
  type AtOnce,
  atOnceOptions,
  changeItem,
  patchServerCopy,
  serverCopyOf,
  shownIn,
  withValues,
} from "./optimistic";

interface Machine {
  id: string;
  work: boolean;
  note: string;
}
type Change = { id: string } & Partial<Omit<Machine, "id">>;

const KEY = ["fleet"];

/** A request the test answers when it wants to. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const machine = (id: string, values: Partial<Machine> = {}): Machine => ({ id, work: false, note: "", ...values });
/** Lets what was answered go through the caches. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

let client: QueryClient;
let sent: { vars: Change; answer: ReturnType<typeof deferred<void>> }[];
let reads: ReturnType<typeof deferred<Machine[]>>[];
const failed = vi.fn<(error: Error) => void>();

const options: AtOnce<Change, void> = {
  save: (vars) => {
    const answer = deferred<void>();
    sent.push({ vars, answer });
    return answer.promise;
  },
  shows: ({ id, ...patch }) => [shownIn<Machine[]>(KEY, (list) => changeItem(list, id, (m) => withValues(m, patch)))],
  order: ({ id }) => id,
  failed,
};

const change = (vars: Change) =>
  void new MutationObserver(client, atOnceOptions(client, options)).mutate(vars).catch(() => {});
const shown = (id = "a") => client.getQueryData<Machine[]>(KEY)?.find((m) => m.id === id);
/** The page reads the list again, as an event has it do. */
const refetch = () => void client.invalidateQueries({ queryKey: KEY });

beforeEach(() => {
  failed.mockReset();
  sent = [];
  reads = [];
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(KEY, [machine("a"), machine("b")]);
  const observer = new QueryObserver(client, {
    queryKey: KEY,
    queryFn: () => {
      const read = deferred<Machine[]>();
      reads.push(read);
      return read.promise;
    },
  });
  return observer.subscribe(() => {});
});

it("shows a change inside mutate, before anything is sent back", () => {
  change({ id: "a", work: true });
  expect(shown()).toEqual(machine("a", { work: true }));
  expect(shown("b")).toEqual(machine("b"));
});

it("ends two quick clicks where the second one put it, and sends them in order", async () => {
  change({ id: "a", work: true });
  change({ id: "a", work: false });
  await settle();
  expect(shown()?.work).toBe(false);
  expect(sent.map((s) => s.vars.work)).toEqual([true]);
  sent[0]!.answer.resolve();
  await settle();
  // The first answer doesn't move it back to the first click.
  expect(shown()?.work).toBe(false);
  expect(sent.map((s) => s.vars.work)).toEqual([true, false]);
  sent[1]!.answer.resolve();
  await settle();
  expect(shown()?.work).toBe(false);
  expect(reads).toHaveLength(0);
});

it("doesn't make a change wait for one to something else", async () => {
  change({ id: "a", work: true });
  change({ id: "b", work: true });
  await settle();
  expect(sent.map((s) => s.vars.id)).toEqual(["a", "b"]);
});

it("keeps a change through a refetch in the middle, with what else that one says", async () => {
  change({ id: "a", work: true });
  refetch();
  reads[0]!.resolve([machine("a", { note: "new" }), machine("b")]);
  await settle();
  expect(shown()).toEqual(machine("a", { work: true, note: "new" }));
});

it("isn't undone by a read from before it that lands after it was saved", async () => {
  refetch();
  change({ id: "a", work: true });
  await settle();
  sent[0]!.answer.resolve();
  await settle();
  reads[0]!.resolve([machine("a"), machine("b")]);
  await settle();
  expect(shown()?.work).toBe(true);
  // Whether that read was from before the change, or somebody changed it back since, only another one can say.
  expect(reads).toHaveLength(2);
  reads[1]!.resolve([machine("a"), machine("b")]);
  await settle();
  expect(shown()?.work).toBe(false);
  expect(reads).toHaveLength(2);
});

it("asks nothing more when the read has the change", async () => {
  change({ id: "a", work: true });
  await settle();
  refetch();
  sent[0]!.answer.resolve();
  await settle();
  reads[0]!.resolve([machine("a", { work: true }), machine("b")]);
  await settle();
  expect(shown()?.work).toBe(true);
  expect(reads).toHaveLength(1);
});

it("goes back when it fails, says so and reads the list again", async () => {
  change({ id: "a", work: true });
  await settle();
  sent[0]!.answer.reject(new Error("no"));
  await settle();
  // At once: the list may not be readable either.
  expect(shown()?.work).toBe(false);
  expect(failed.mock.calls[0]?.[0].message).toBe("no");
  expect(reads).toHaveLength(1);
});

it("takes back only the change that failed, with another behind it", async () => {
  change({ id: "a", work: true });
  change({ id: "a", note: "mine" });
  await settle();
  sent[0]!.answer.reject(new Error("no"));
  await settle();
  expect(shown()).toEqual(machine("a", { note: "mine" }));
  expect(sent).toHaveLength(2);
  sent[1]!.answer.resolve();
  await settle();
  expect(shown()).toEqual(machine("a", { note: "mine" }));
});

it("goes back to what the server says now, not to what was shown at the click", async () => {
  change({ id: "a", note: "mine" });
  refetch();
  reads[0]!.resolve([machine("a", { note: "theirs" }), machine("b")]);
  await settle();
  expect(shown()?.note).toBe("mine");
  sent[0]!.answer.reject(new Error("no"));
  await settle();
  expect(shown()?.note).toBe("theirs");
});

it("takes another browser's later change to the same thing", async () => {
  change({ id: "a", work: true });
  await settle();
  // The server had ours, then theirs, and both of its events arrived before our answer did.
  refetch();
  reads[0]!.resolve([machine("a"), machine("b")]);
  await settle();
  expect(shown()?.work).toBe(true);
  sent[0]!.answer.resolve();
  await settle();
  expect(reads).toHaveLength(2);
  reads[1]!.resolve([machine("a"), machine("b")]);
  await settle();
  expect(shown()?.work).toBe(false);
  // And one after it is saved is simply read.
  refetch();
  reads[2]!.resolve([machine("a", { note: "theirs" }), machine("b")]);
  await settle();
  expect(shown()).toEqual(machine("a", { note: "theirs" }));
});

it("shows in a query that is read for the first time while it is saved", async () => {
  client.removeQueries({ queryKey: KEY });
  const observer = new QueryObserver(client, { queryKey: KEY, queryFn: async () => [machine("a")] });
  const stop = observer.subscribe(() => {});
  change({ id: "a", work: true });
  await settle();
  await vi.waitFor(() => expect(shown()).toEqual(machine("a", { work: true })));
  sent[0]!.answer.reject(new Error("no"));
  await settle();
  expect(shown()?.work).toBe(false);
  stop();
});

it("isn't undone by a first read that lands after it was saved", async () => {
  // A task's panel opened from its card, whose menu then changed it: the panel has no data yet.
  const first = ["task"];
  const answers: ReturnType<typeof deferred<Machine[]>>[] = [];
  const observer = new QueryObserver(client, {
    queryKey: first,
    queryFn: () => {
      const answer = deferred<Machine[]>();
      answers.push(answer);
      return answer.promise;
    },
  });
  const stop = observer.subscribe(() => {});
  const inBoth: AtOnce<Change, void> = {
    ...options,
    shows: (vars, read) => [
      ...options.shows(vars, read),
      ...options.shows(vars, read).map((s) => ({ ...s, queryKey: first })),
    ],
  };
  const make = (vars: Change) =>
    void new MutationObserver(client, atOnceOptions(client, inBoth)).mutate(vars).catch(() => {});
  const inFirst = () => client.getQueryData<Machine[]>(first)?.[0];
  make({ id: "a", work: true });
  make({ id: "b", work: true });
  make({ id: "a", note: "mine" });
  await settle();
  sent[0]!.answer.resolve();
  await settle();
  expect(inFirst()).toBeUndefined();
  // News of it before there is anything to put it in.
  patchServerCopy<Machine[]>(client, first, (list) => [...list, machine("c")]);
  sent[1]!.answer.reject(new Error("no"));
  await settle();
  answers[0]!.resolve([machine("a"), machine("b")]);
  await settle();
  // The saved one is kept, the one on its way is on top, and the refused one isn't in it.
  expect(client.getQueryData(first)).toEqual([machine("a", { work: true, note: "mine" }), machine("b")]);
  expect(answers).toHaveLength(2);
  answers[1]!.resolve([machine("a", { work: true }), machine("b")]);
  sent[2]!.answer.resolve();
  await settle();
  expect(inFirst()).toEqual(machine("a", { work: true, note: "mine" }));
  stop();
});

it("puts an event's news under the change, so that going back keeps it", async () => {
  change({ id: "a", work: true });
  await settle();
  patchServerCopy<Machine[]>(client, KEY, (list) => [...list, machine("c")]);
  expect(shown()?.work).toBe(true);
  expect(shown("c")).toBeDefined();
  sent[0]!.answer.reject(new Error("no"));
  await settle();
  expect(shown()?.work).toBe(false);
  expect(shown("c")).toBeDefined();
  // With nothing being saved it is a plain write to the cache.
  patchServerCopy<Machine[]>(client, KEY, (list) => list.filter((m) => m.id !== "c"));
  expect(shown("c")).toBeUndefined();
});

it("leaves a list that was marked to be read again marked", async () => {
  const idle = ["idle"];
  client.setQueryData(idle, [machine("a")]);
  await client.invalidateQueries({ queryKey: idle });
  const both: AtOnce<Change, void> = {
    ...options,
    shows: (vars, read) => options.shows(vars, read).map((s) => ({ ...s, queryKey: idle })),
  };
  void new MutationObserver(client, atOnceOptions(client, both)).mutate({ id: "a", work: true }).catch(() => {});
  expect(client.getQueryData<Machine[]>(idle)?.[0]?.work).toBe(true);
  expect(client.getQueryState(idle)?.isInvalidated).toBe(true);
});

it("has what the earlier change did in the server's copy when the next one is sent", async () => {
  const sees: unknown[] = [];
  const saving: AtOnce<Change, void> = {
    ...options,
    save: (vars) => {
      sees.push(serverCopyOf<Machine[]>(client, KEY)?.[0]);
      return options.save(vars);
    },
  };
  const make = (vars: Change) =>
    void new MutationObserver(client, atOnceOptions(client, saving)).mutate(vars).catch(() => {});
  make({ id: "a", work: true });
  make({ id: "a", note: "refused" });
  make({ id: "a", note: "mine" });
  await settle();
  sent[0]!.answer.resolve();
  await settle();
  sent[1]!.answer.reject(new Error("no"));
  await settle();
  // Neither its own change nor one that was refused.
  expect(sees).toEqual([machine("a"), machine("a", { work: true }), machine("a", { work: true })]);
});

it("works a change that depends on the data out again as it is sent, without one that was refused", async () => {
  const notes: string[] = [];
  // Sets the note to what it was with a letter more.
  const longer: AtOnce<{ letter: string }, void> = {
    save: ({ letter }) => options.save({ id: "a", note: notes.find((n) => n.endsWith(letter))! }),
    shows: ({ letter }, read) => {
      const note = read<Machine[]>(KEY)!.find((m) => m.id === "a")!.note + letter;
      notes.unshift(note);
      return options.shows({ id: "a", note }, read);
    },
    dependsOnData: true,
    order: () => "a",
    failed,
  };
  const add = (letter: string) =>
    void new MutationObserver(client, atOnceOptions(client, longer)).mutate({ letter }).catch(() => {});
  add("x");
  add("y");
  add("z");
  expect(shown()?.note).toBe("xyz");
  await settle();
  sent[0]!.answer.reject(new Error("no"));
  await settle();
  expect(shown()?.note).toBe("yz");
  expect(sent[1]!.vars.note).toBe("y");
  sent[1]!.answer.resolve();
  await settle();
  expect(sent[2]!.vars.note).toBe("yz");
  sent[2]!.answer.resolve();
  await settle();
  expect(shown()?.note).toBe("yz");
});
