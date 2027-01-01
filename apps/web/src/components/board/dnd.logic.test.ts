import type { TaskStatus } from "@repo/contracts";
import { expect, it } from "vitest";
import { PRIORITY_ROW_ID } from "./board.logic";
import { computeDrop, type DropResult } from "./dnd.logic";

/** Card "a" of project "p", in epic "e", picked up in `from` and dropped in a cell that shows `cards`. */
const drop = (
  from: [row: string, status: TaskStatus],
  to: [row: string, status: TaskStatus],
  cards: string,
  over: string | null = null,
) =>
  computeDrop({
    task: { id: "a", rowId: from[0], status: from[1], projectId: "p", epicId: "e" },
    target: { rowId: to[0], status: to[1] },
    cellTaskIds: cards.split(" ").filter(Boolean),
    overTaskId: over,
  });

const PRIORITY = PRIORITY_ROW_ID;

it.each<[string, DropResult, DropResult]>([
  // Within its column.
  ["down onto the last card", drop(["p", "planned"], ["p", "planned"], "a b c", "c"), at("planned", { afterId: "c" })],
  ["down onto the next card", drop(["p", "planned"], ["p", "planned"], "a b c", "b"), at("planned", { afterId: "b" })],
  ["up onto the first card", drop(["p", "planned"], ["p", "planned"], "b c a", "b"), at("planned", { beforeId: "b" })],
  ["up between two cards", drop(["p", "planned"], ["p", "planned"], "b c a", "c"), at("planned", { afterId: "b" })],
  ["back on itself", drop(["p", "planned"], ["p", "planned"], "b a c", "a"), { kind: "noop" }],
  // Into another column, whose cards already show it where the preview put it.
  ["where the preview has it", drop(["p", "planned"], ["p", "review"], "x a y"), at("review", { afterId: "x" })],
  ["onto a card there", drop(["p", "planned"], ["p", "review"], "a x y", "y"), at("review", { afterId: "y" })],
  ["onto the first card there", drop(["p", "planned"], ["p", "review"], "x y a", "x"), at("review", { beforeId: "x" })],
  ["into an empty column", drop(["p", "planned"], ["p", "review"], "a"), at("review")],
  // Done is newest first, so nothing is placed in it.
  ["into Done", drop(["p", "planned"], ["p", "done"], "a x", "x"), at("done")],
  ["within Done", drop(["p", "done"], ["p", "done"], "a x", "x"), { kind: "noop" }],
  // A card never changes project or epic.
  ["into another project", drop(["p", "planned"], ["q", "review"], "x"), { kind: "invalid" }],
  ["into an epic's band", drop(["p", "planned"], ["e", "review"], "x"), { kind: "invalid" }],
  ["out of its epic's band", drop(["e", "planned"], ["p", "review"], "x"), { kind: "invalid" }],
  // The priority lane mixes projects, so a card there has no place in its column. Leaving it ends its priority.
  ["along the priority lane", drop([PRIORITY, "planned"], [PRIORITY, "review"], "x y", "y"), at("review")],
  ["up the priority lane", drop([PRIORITY, "planned"], [PRIORITY, "planned"], "x a", "x"), { kind: "noop" }],
  [
    "out of it to its project",
    drop([PRIORITY, "planned"], ["p", "review"], "x y", "y"),
    at("review", { afterId: "x", clearPriority: true }),
  ],
  [
    "out of it to its epic",
    drop([PRIORITY, "planned"], ["e", "review"], "x y", "y"),
    at("review", { afterId: "x", clearPriority: true }),
  ],
  [
    "out of it to its project, same column",
    drop([PRIORITY, "planned"], ["p", "planned"], ""),
    { kind: "noop", clearPriority: true },
  ],
  ["out of it to another project", drop([PRIORITY, "planned"], ["q", "review"], "x"), { kind: "invalid" }],
])("a card dropped %s moves only as shown", (_, result, move) => {
  expect(result).toEqual(move);
});

function at(status: TaskStatus, place: { afterId?: string; beforeId?: string; clearPriority?: true } = {}): DropResult {
  return { kind: "move", status, ...place };
}
