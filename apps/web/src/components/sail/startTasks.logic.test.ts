import type { TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  checkText,
  dontStartResult,
  fromText,
  looksOnOpen,
  machineText,
  outcomeOf,
  startLabel,
  startResult,
  startRows,
  stillAnswered,
  tasksToStart,
  tickableAtOnce,
  waitingTitle,
  withArrivals,
  withDepartures,
  withoutTicks,
  withTicks,
} from "./startTasks.logic";
import { listWords } from "~/components/task/runOn.logic";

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

describe("the tasks it lists", () => {
  it("are the ones that wait, in number order", () => {
    const tasks = [
      task(3),
      task(1),
      task(2, null),
      task(4, "v1", { sail: null }),
      task(5, "v1", { status: "backlog" }),
    ];
    expect(tasksToStart(tasks).map((t) => t.number)).toEqual([1, 3]);
  });

  it("say what Sail may merge", () => {
    const merges = (over: Partial<TaskSummary>) => startRows([task(1, "v1", over)], {})[0]!.merges;
    expect(merges({})).toBe(false);
    expect(merges({ autoMerge: true })).toBe(true);
  });

  it("say when each checks with the owner", () => {
    const text = (over: Partial<TaskSummary>) => checkText(startRows([task(1, "v1", over)], {})[0]!);
    const inEpic = { integrationBranch: "epic/9-checkout" };
    expect(text({})).toBe("Checks with you: before it merges");
    expect(text({ autoMerge: true })).toBe("Checks with you: never");
    expect(text({ mockupFirst: true })).toBe("Checks with you: mockup first");
    expect(text(inEpic)).toBe("Checks with you: with the epic");
    expect(text({ ...inEpic, mockupFirst: true })).toBe("Checks with you: mockup first, then with the epic");
  });

  it("say where each came from and runs", () => {
    expect(fromText(task(1).gate)).toBe("From the agent or app claude-code");
    expect(fromText(null)).toBeNull();
    expect(machineText({ state: "any" } as Parameters<typeof machineText>[0])).toBe("Any machine");
    const machines = ["engine", "bridge", "atlas", "shuttle"].map((name) => ({ id: name, name }));
    const onList = (mode: "only" | "except", ids: string[]) =>
      machineText({ state: "any", source: "task", runOn: "", list: listWords({ mode, ids }, machines) });
    expect(onList("only", ["engine", "bridge", "atlas", "shuttle"])).toBe("engine, bridge, atlas or shuttle");
    expect(onList("except", ["shuttle"])).toBe("Any machine but shuttle");
    expect(onList("only", ["gone"])).toBe("No machine left");
    expect(machineText({ state: "here" })).toBe("No machine chosen");
    expect(machineText(null)).toBe("Its machine isn't loaded yet");
  });
});

describe("the ticks", () => {
  it("are on for what was there when it opened", () => {
    const waiting = [task(1), task(2)];
    expect(rowsOf(waiting, looksOnOpen({}, waiting))).toEqual([
      [1, true, null],
      [2, true, null],
    ]);
  });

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

  it("start over when nothing it showed waits any more", () => {
    expect(rowsOf([task(2)], looksOnOpen(looksOnOpen({}, [task(1)]), [task(2)]))).toEqual([[2, true, null]]);
  });

  it("leave out one that started or went", () => {
    expect(rowsOf([task(2)], looksOnOpen({}, [task(1), task(2)]))).toEqual([[2, true, null]]);
  });

  it("Select all leaves a changed one alone", () => {
    const looks = looksOnOpen({}, [task(1), task(2)]);
    const now = [task(1, "v2"), task(2), task(3)];
    const all = withTicks(looks, tickableAtOnce(startRows(now, looks)), true);
    expect(rowsOf(now, all)).toEqual([
      [1, false, "changed"],
      [2, true, null],
      [3, true, null],
    ]);
  });

  it("are kept, and a change still told, after going to read a task", () => {
    const shown = withTicks(looksOnOpen({}, [task(1), task(2)]), [task(2)], false);
    const now = [task(1, "v2"), task(2)];
    expect(rowsOf(now, looksOnOpen(shown, now))).toEqual([
      [1, false, "changed"],
      [2, false, null],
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
  it("hides what was answered, and shows it again once it changes", () => {
    const looks = looksOnOpen({}, [task(1), task(2)]);
    expect(rowsOf([task(1), task(2)], looks, { t1: "v1" })).toEqual([[2, true, null]]);
    expect(rowsOf([task(1, "v2")], looks, { t1: "v1" })).toEqual([[1, false, "changed"]]);
  });

  it("goes by the gate of the server's answer", () => {
    const approval = { at: "2026-12-27T00:00:00.000Z", how: "sail" as const, by: null };
    const approved = { gate: { origin, approval, needed: false, version: null } } as Pick<TaskSummary, "gate">;
    expect(outcomeOf(approved)).toBe("approved");
    expect(outcomeOf(task(1, "v2"))).toBe("changed");
  });

  it("says how many were approved, and which weren't", () => {
    const answers = [
      { task: task(1), outcome: "approved" as const },
      { task: task(2), outcome: "changed" as const },
      { task: task(3), outcome: "failed" as const },
    ];
    const rows = startRows([task(2, "v2"), task(3)], {});
    expect(startResult(answers.slice(0, 1), rows)).toEqual({
      title: "Approved 1 task for Sail to start",
      problem: null,
    });
    expect(startResult(answers, rows)).toEqual({
      title: "Approved 1 of 3 tasks",
      problem: "#2 changed since you read it, so it still waits. #3 couldn't be saved. Try again.",
    });
    expect(dontStartResult(answers.slice(0, 1), rows)).toEqual({ title: "Turned Sail off for 1 task", problem: null });
    expect(dontStartResult([answers[0]!, answers[2]!], rows)).toEqual({
      title: "Turned Sail off for 1 of 2 tasks",
      problem: "#3 couldn't be saved. Try again.",
    });
  });
});

it("still says which weren't when they left the list, and not to try those again", () => {
  const answers = [
    { task: task(1), outcome: "approved" as const },
    { task: task(2), outcome: "changed" as const },
    { task: task(3), outcome: "failed" as const },
  ];
  expect(startResult(answers, [])).toEqual({
    title: "Approved 1 of 3 tasks",
    problem: "#2, #3 left the list meanwhile, so there is nothing to try again for them.",
  });
  expect(startResult(answers, startRows([task(2, "v2")], {})).problem).toBe(
    "#2 changed since you read it, so it still waits. #3 left the list meanwhile, so there is nothing to try again for it.",
  );
  expect(dontStartResult([answers[0]!, answers[2]!], [])).toEqual({
    title: "Turned Sail off for 1 of 2 tasks",
    problem: "#3 left the list meanwhile, so there is nothing to try again for it.",
  });
});

it("counts tasks in its button and its row", () => {
  expect([0, 1, 19].map(startLabel)).toEqual(["Start tasks", "Start 1 task", "Start 19 tasks"]);
  expect([1, 19].map(waitingTitle)).toEqual([
    "1 task waits for your yes to start",
    "19 tasks wait for your yes to start",
  ]);
});
