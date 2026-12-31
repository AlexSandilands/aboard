import { beforeEach, expect, it } from "vitest";
import { holdsDrafts } from "~/lib/drafts";
import { savePending, usePending } from "./pendingRunOn.logic";

const unsaved = () => holdsDrafts(null);
const state = () => usePending.getState();

beforeEach(() => usePending.setState({ pending: [] }));

function choose() {
  state().add({ machineId: "engine", projectId: "shop", target: { kind: "task", taskId: "t1", label: "#1" } });
  return state().pending[0]!;
}

/** A save the server hasn't answered. */
function slowSave() {
  let answer = { save: () => {}, refuse: () => {} };
  const save = () =>
    new Promise<void>((resolve, reject) => (answer = { save: resolve, refuse: () => reject(new Error("no")) }));
  return { save, answer: () => answer };
}

it("counts a choice as unsaved while it waits for the clone, and no longer once it is dropped", () => {
  const choice = choose();
  expect(unsaved()).toBe(true);
  state().remove(choice);
  expect(unsaved()).toBe(false);
});

it("still counts once the clone is done, until the choice is saved", async () => {
  const { save, answer } = slowSave();
  const saved = savePending(choose(), save);
  // It waits for no clone any more, so nothing saves it twice.
  expect(state().pending).toEqual([]);
  await Promise.resolve();
  expect(unsaved()).toBe(true);
  answer().save();
  await saved;
  expect(unsaved()).toBe(false);
});

it("lets go when the save is refused, which the caller hears", async () => {
  const { save, answer } = slowSave();
  const saved = savePending(choose(), save);
  expect(unsaved()).toBe(true);
  answer().refuse();
  await expect(saved).rejects.toThrow("no");
  expect(unsaved()).toBe(false);
});
