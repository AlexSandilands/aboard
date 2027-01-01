import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { type AtOnce, atOnceOptions, changeItem, patchServerCopy, shownIn, withValues } from "./optimistic";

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
