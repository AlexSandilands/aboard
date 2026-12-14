import { beforeEach, expect, it } from "vitest";
import { isOffline, isReadOnly, useConnection } from "./connection";

beforeEach(() => useConnection.setState({ phase: "opening", archived: false }));

it("takes no edits on an archived board, whose server can still be asked", () => {
  expect([isReadOnly(), isOffline()]).toEqual([false, false]);
  useConnection.getState().setArchived(true);
  expect([isReadOnly(), isOffline()]).toEqual([true, false]);
  useConnection.getState().setArchived(false);
  expect(isReadOnly()).toBe(false);
});

it("takes no edits while the server can't be reached", () => {
  useConnection.setState({ phase: "offline" });
  expect([isReadOnly(), isOffline()]).toEqual([true, true]);
});
