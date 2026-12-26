import { beforeEach, expect, it } from "vitest";
import { addRow, removeAdded, retryAdded, useAddingStore } from "./adding.logic";

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
/** What the list shows, read from the store each time as one that was folded and opened again does. */
const rows = (list = "phase") =>
  (useAddingStore.getState().rows[list] ?? []).map(({ title, refused }) => (refused ? `${title} refused` : title));

let sent: { title: string; saved: () => void; refuse: () => void }[];
const save = (title: string) =>
  new Promise<void>((resolve, reject) => {
    sent.push({ title, saved: resolve, refuse: () => reject(new Error("no")) });
  });

beforeEach(() => {
  sent = [];
  useAddingStore.setState({ rows: {} });
});

it("adds to a list one after another, whatever was unmounted between, and others don't wait", async () => {
  addRow("phase", "one", save);
  addRow("phase", "two", save);
  addRow("other", "three", save);
  await settle();
  expect(rows()).toEqual(["one", "two"]);
  expect(sent.map((s) => s.title)).toEqual(["one", "three"]);
  sent[0]!.saved();
  await settle();
  expect(rows()).toEqual(["two"]);
  expect(sent.map((s) => s.title)).toEqual(["one", "three", "two"]);
  sent[1]!.saved();
  sent[2]!.saved();
  await settle();
  expect(useAddingStore.getState().rows).toEqual({});
});

it("keeps a refused row to try again or remove, and goes on with the next", async () => {
  addRow("phase", "one", save);
  addRow("phase", "two", save);
  await settle();
  sent[0]!.refuse();
  await settle();
  expect(rows()).toEqual(["one refused", "two"]);
  const [refused] = useAddingStore.getState().rows["phase"]!;
  retryAdded("phase", refused!, save);
  expect(rows()).toEqual(["one", "two"]);
  await settle();
  // After the one that is on its way.
  expect(sent.map((s) => s.title)).toEqual(["one", "two"]);
  sent[1]!.saved();
  await settle();
  sent[2]!.refuse();
  await settle();
  expect(rows()).toEqual(["one refused"]);
  removeAdded("phase", refused!.key);
  expect(rows()).toEqual([]);
});
