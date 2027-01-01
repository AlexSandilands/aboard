import type { TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  looksOnOpen,
  outcomeOf,
  startRows,
  stillAnswered,
  tickableAtOnce,
  withArrivals,
  withDepartures,
  withoutTicks,
  withTicks,
} from "./startTasks.logic";

const origin = { kind: "client" as const, id: null, name: "claude-code", cameFrom: null };

/** A planned task an agent flagged, at version `version`. */
const task = (number: number, version: string | null = "v1", more: Partial<TaskSummary> = {}): TaskSummary =>
  ({
    id: `t${number}`,
    number,
    numberPrefix: null,
    title: `Task ${number}`,
    kind: "task",
    manual: false,
    status: "planned",
    sail: true,
    archivedAt: null,
    autoMerge: null,
    gate: { origin, approval: null, needed: version !== null, version },
    ...more,
  }) as TaskSummary;

const rowsOf = (...args: Parameters<typeof startRows>) =>
  startRows(...args).map((row) => [row.task.number, row.ticked, row.mark]);

describe("the ticks", () => {
  it("go off a task that changed, until it is ticked again as it is now", () => {
    const looks = looksOnOpen({}, [task(1), task(2)]);
    const now = [task(1, "v2"), task(2)];
    expect(rowsOf(now, looks)).toEqual([
      [1, false, "changed"],
      [2, true, null],
    ]);
    const again = withTicks(looks, [now[0]!], true);
    expect(rowsOf(now, again)[0]).toEqual([1, true, null]);
    // And off again when it changes once more.
    expect(rowsOf([task(1, "v3")], again)).toEqual([[1, false, "changed"]]);
  });

  it("go off one that Sail may now merge, which its version doesn't say", () => {
    const looks = looksOnOpen({}, [task(1)]);
    expect(rowsOf([task(1, "v1", { autoMerge: true })], looks)).toEqual([[1, false, "changed"]]);
  });

  it("are never on for one that came in while it was open", () => {
    const looks = looksOnOpen({}, [task(1)]);
    expect(rowsOf([task(1), task(2)], looks)).toEqual([
      [1, true, null],
      [2, false, "new"],
    ]);
  });

  it("are noted as they come in, so one that changes after that is told, and Select all leaves it out", () => {
    const opened = looksOnOpen({}, [task(1)]);
    expect(withArrivals(opened, [task(1)])).toBe(opened);
    const looks = withArrivals(opened, [task(1), task(2)]);
    expect(rowsOf([task(1), task(2)], looks)).toEqual([
      [1, true, null],
      [2, false, "new"],
    ]);
    const now = [task(1), task(2, "v2")];
    expect(rowsOf(now, looks)[1]).toEqual([2, false, "changed"]);
    const all = withTicks(looks, tickableAtOnce(startRows(now, looks)), true);
    expect(rowsOf(now, all)[1]).toEqual([2, false, "changed"]);
    expect(rowsOf([task(2)], withTicks(looks, [task(2)], true))).toEqual([[2, true, null]]);
  });

  it("stay off what came in before or while the owner went to read a task", () => {
    const shown = withArrivals(looksOnOpen({}, [task(1)]), [task(1), task(2), task(3)]);
    const now = [task(1), task(2), task(3, "v2"), task(4)];
    expect(rowsOf(now, looksOnOpen(shown, now))).toEqual([
      [1, true, null],
      [2, false, "new"],
      [3, false, "changed"],
      [4, false, "new"],
    ]);
  });
});

describe("a task flagged again during the same review", () => {
  const opened = looksOnOpen({}, [task(1), task(2)]);
  const again = [
    [1, false, "new"],
    [2, true, null],
  ];

  it("is unticked after Don't start these, also when the window closed to read another", () => {
    // Declined, and the board hasn't said so yet.
    const looks = withoutTicks(opened, ["t1"]);
    const answered = { t1: "v1" };
    expect(rowsOf([task(1), task(2)], looks, answered)).toEqual([[2, true, null]]);
    expect(stillAnswered(answered, [task(1), task(2)])).toBe(answered);
    // It leaves the list, and an agent flags it again at the same version: with the window open,
    const after = stillAnswered(answered, [task(2)]);
    expect(after).toEqual({});
    expect(rowsOf([task(1), task(2)], withDepartures(looks, [task(2)]), after)).toEqual(again);
    // and opened again, whether or not the page saw it go.
    for (const kept of [looks, withDepartures(looks, [task(2)])]) {
      expect(rowsOf([task(1), task(2)], looksOnOpen(kept, [task(1), task(2)]))).toEqual(again);
      // The one it was left for gone too.
      expect(rowsOf([task(1)], looksOnOpen(kept, [task(1)]))).toEqual([[1, false, "new"]]);
    }
  });

  it("is unticked when it left the list some other way, until the owner ticks it", () => {
    const looks = withDepartures(opened, [task(2)]);
    expect(rowsOf([task(1), task(2)], looks)).toEqual(again);
    expect(rowsOf([task(1, "v2"), task(2)], looks)[0]).toEqual([1, false, "changed"]);
    expect(withDepartures(looks, [task(2)])).toBe(looks);
    expect(rowsOf([task(1)], withTicks(looks, [task(1)], true))).toEqual([[1, true, null]]);
  });
});

describe("after a yes", () => {
  it("goes by the gate of the server's answer", () => {
    const approval = { at: "2026-12-27T00:00:00.000Z", how: "sail" as const, by: null };
    const approved = { gate: { origin, approval, needed: false, version: null } } as Pick<TaskSummary, "gate">;
    expect(outcomeOf(approved)).toBe("approved");
    expect(outcomeOf(task(1, "v2"))).toBe("changed");
  });
});
