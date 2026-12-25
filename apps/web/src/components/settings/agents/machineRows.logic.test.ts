import { expect, it } from "vitest";
import { countRows, type MachineRow, rowMatches, type RowFilter } from "./machineRows.logic";

const row = (name: string, over: Partial<MachineRow> = {}): MachineRow => ({
  name,
  attention: false,
  offline: false,
  ...over,
});
const rows = [
  row("devbox", { note: "Dedicated GPU" }),
  row("laptop", { attention: true }),
  row("attic", { offline: true }),
  row("build-1", { attention: true, offline: true }),
];
const found = (query: string, filter: RowFilter = "all") =>
  rows.filter((r) => rowMatches(r, { query, filter })).map((r) => r.name);

it("finds machines by name and note", () => {
  expect(found("")).toHaveLength(4);
  expect(found(" GPU ")).toEqual(["devbox"]);
  expect(found("LAP")).toEqual(["laptop"]);
});

it("filters them, together with the search, and counts what each filter leaves", () => {
  expect(found("", "attention")).toEqual(["laptop", "build-1"]);
  expect(found("build", "offline")).toEqual(["build-1"]);
  expect(found("dev", "offline")).toEqual([]);
  expect(countRows(rows)).toEqual({ all: 4, attention: 2, offline: 2 });
});
