import { describe, expect, it } from "vitest";
import {
  ANY_MACHINE,
  RUN_HERE,
  SetRunOnInput,
  codeMachineOf,
  emptyListReason,
  goesAtPick,
  handsOverAtLaunch,
  listAllows,
  machineListOf,
  machineListPhrase,
  machineListText,
  machineListValue,
  movesForCode,
  chosenRunOn,
  resolveRunOn,
  runOnLocked,
  RunOn,
  withMachineReplaced,
} from "./runOn.ts";

const known = (id: string) => id === "engine" || id === "mini";

describe("SetRunOnInput", () => {
  it("takes a choice alone, or one that hands the task over", () => {
    expect(SetRunOnInput.parse({ runOn: null })).toEqual({ runOn: null });
    expect(SetRunOnInput.parse({ runOn: "engine", handOver: true })).toEqual({ runOn: "engine", handOver: true });
    expect(SetRunOnInput.parse({ runOn: "engine", handOver: true, approving: "a.b" }).approving).toBe("a.b");
    expect(SetRunOnInput.safeParse({ runOn: "engine", handOver: "yes" }).success).toBe(false);
    expect(SetRunOnInput.safeParse({ handOver: true }).success).toBe(false);
  });
});

describe("chosenRunOn", () => {
  it("is the first choice that counts, as it is stored, past a machine that was removed", () => {
    const onBoard = (id: string) => id === "engine";
    expect(chosenRunOn("gone", "engine", onBoard, "only:gone")).toEqual({ runOn: "only:gone", source: "epic" });
    expect(chosenRunOn("gone", "engine", onBoard, "gone")).toEqual({ runOn: "engine", source: "project" });
    expect(chosenRunOn(RUN_HERE, "engine", onBoard)).toEqual({ runOn: RUN_HERE, source: "task" });
    expect(chosenRunOn(null, "gone", onBoard, RUN_HERE)).toBeNull();
  });
});

describe("resolveRunOn", () => {
  it("takes the task's own choice first", () => {
    expect(resolveRunOn("mini", "engine", known)).toEqual({ machineId: "mini", source: "task", any: false });
    expect(resolveRunOn(RUN_HERE, "engine", known)).toEqual({ machineId: null, source: "task", any: false });
  });

  it("follows the project's default when the task has none", () => {
    expect(resolveRunOn(null, "engine", known)).toEqual({ machineId: "engine", source: "project", any: false });
    expect(resolveRunOn(undefined, RUN_HERE, known)).toEqual({ machineId: null, source: "project", any: false });
  });

  it("takes the epic's choice before the project's, and never this machine from it", () => {
    expect(resolveRunOn(null, "engine", known, "mini")).toEqual({ machineId: "mini", source: "epic", any: false });
    expect(resolveRunOn("engine", "engine", known, ANY_MACHINE)).toMatchObject({ machineId: "engine", source: "task" });
    expect(resolveRunOn(null, "engine", known, RUN_HERE)).toMatchObject({ machineId: "engine", source: "project" });
  });

  it("says Any machine, with no machine until the board picks one", () => {
    expect(resolveRunOn(ANY_MACHINE, "engine", known)).toEqual({ machineId: null, source: "task", any: true });
    expect(resolveRunOn(null, ANY_MACHINE, known, null)).toEqual({ machineId: null, source: "project", any: true });
  });

  it("skips a machine the board no longer has", () => {
    expect(resolveRunOn("gone", "engine", known)).toEqual({ machineId: "engine", source: "project", any: false });
    expect(resolveRunOn("gone", "gone too", known)).toEqual({ machineId: null, source: "board", any: false });
  });
});

describe("a list of machines (ADR 0053)", () => {
  const machines = [
    { id: "3", name: "Engine" },
    { id: "1", name: "Bridge" },
    { id: "2", name: "shuttle" },
    { id: "4", name: "pod" },
  ];
  const only = (...ids: string[]) => ({ mode: "only" as const, ids });
  const except = (...ids: string[]) => ({ mode: "except" as const, ids });

  it("is written with its machines sorted, each once, and read back", () => {
    expect(machineListValue("only", ["b", "a", "b"])).toBe("only:a,b");
    expect(machineListOf("only:b,a,a")).toEqual(only("a", "b"));
    expect(machineListOf("except: a , ")).toEqual(except("a"));
    expect(machineListOf("only:")).toEqual(only());
    for (const other of [ANY_MACHINE, RUN_HERE, "engine", "", null, undefined]) {
      expect(machineListOf(other)).toBeNull();
    }
    expect(
      RunOn.safeParse(
        machineListValue(
          "only",
          Array(50)
            .fill(0)
            .map((_, n) => `${n}`.padStart(36, "0")),
        ),
      ).success,
    ).toBe(true);
  });

  it("lets only its machines take the task, or any but them", () => {
    expect(listAllows(only("a"), "a")).toBe(true);
    expect(listAllows(only("a"), "b")).toBe(false);
    expect(listAllows(except("a"), "a")).toBe(false);
    expect(listAllows(except("a"), "added later")).toBe(true);
    expect(listAllows(undefined, "a")).toBe(true);
  });

  it("is a choice at each step, with no machine until the board picks one", () => {
    expect(resolveRunOn("only:mini", "engine", known, "any")).toEqual({
      machineId: null,
      source: "task",
      any: true,
      list: only("mini"),
    });
    expect(resolveRunOn(null, "engine", known, "except:mini")).toMatchObject({ source: "epic", list: except("mini") });
    expect(resolveRunOn(null, "only:mini", known)).toMatchObject({ source: "project", list: only("mini") });
    expect(resolveRunOn("engine", "only:mini", known).list).toBeUndefined();
  });

  it("stays the choice once its machines are gone, rather than follow the project", () => {
    expect(resolveRunOn("only:gone", "engine", known)).toMatchObject({ machineId: null, source: "task", any: true });
  });

  it("is said in a few words, leaving out what was removed", () => {
    expect(machineListText(only("1", "3"), machines)).toBe("Engine or Bridge");
    expect(machineListText(only("1", "2", "3"), machines)).toBe("Engine, Bridge or shuttle");
    expect(machineListText(only("1", "2", "3", "4"), machines)).toBe("Engine, Bridge or 2 more");
    expect(machineListText(only("1", "2", "3", "4"), machines, { full: true })).toBe("Engine, Bridge, shuttle or pod");
    expect(machineListText(except("2"), machines)).toBe("Any but shuttle");
    expect(machineListText(except("1", "2"), machines)).toBe("Any but Bridge and shuttle");
    expect(machineListText(only("1", "gone"), machines)).toBe("Bridge");
    expect(machineListText(only("gone"), machines)).toBe("No machine left");
    expect(machineListText(except("gone"), machines)).toBe("Any machine");
    expect(emptyListReason(only("gone"))).toContain("removed");
    expect(machineListPhrase(only("1", "2", "3", "4"), machines)).toBe("Engine, Bridge, shuttle or pod");
    expect(machineListPhrase(except("2"), machines)).toBe("any machine but shuttle");
    expect(machineListPhrase(except("gone"), machines)).toBe("any machine");
  });

  it("follows a machine whose install was replaced", () => {
    expect(withMachineReplaced("only:a,c", "a", "z")).toBe("only:c,z");
    expect(withMachineReplaced("except:a,c", "a", "c")).toBe("except:c");
    expect(withMachineReplaced("only:ab", "a", "z")).toBe("only:ab");
    expect(withMachineReplaced("a", "a", "z")).toBe("z");
    expect(withMachineReplaced(ANY_MACHINE, "a", "z")).toBe(ANY_MACHINE);
  });
});

describe("runOnLocked", () => {
  it("leaves a task in Backlog or Planned open", () => {
    expect(runOnLocked({ status: "backlog" })).toBe(false);
    expect(runOnLocked({ status: "planned", hold: null })).toBe(false);
  });

  it("leaves a started task no machine holds open, and locks one that is held or done", () => {
    expect(runOnLocked({ status: "in_progress" })).toBe(false);
    expect(runOnLocked({ status: "review", hold: null })).toBe(false);
    expect(runOnLocked({ status: "in_progress", hold: { machineId: "engine" } })).toBe(true);
    expect(runOnLocked({ status: "planned", hold: { machineId: "engine" } })).toBe(true);
    expect(runOnLocked({ status: "done" })).toBe(true);
  });
});

describe("handsOverAtLaunch", () => {
  it("is a code task in Backlog or Planned that no machine holds", () => {
    expect(handsOverAtLaunch({ status: "backlog" })).toBe(true);
    expect(handsOverAtLaunch({ status: "planned" })).toBe(true);
    expect(handsOverAtLaunch({ status: "in_progress" })).toBe(false);
    expect(handsOverAtLaunch({ status: "backlog", hold: { machineId: "engine" } })).toBe(false);
    expect(handsOverAtLaunch({ status: "backlog", kind: "epic" })).toBe(false);
    expect(handsOverAtLaunch({ status: "backlog", manual: true })).toBe(false);
    expect(handsOverAtLaunch({ status: "backlog", archivedAt: "2026-11-01T00:00:00.000Z" })).toBe(false);
  });
});

describe("goesAtPick", () => {
  it("is a code task in In Progress or Review that no machine holds", () => {
    expect(goesAtPick({ status: "in_progress" })).toBe(true);
    expect(goesAtPick({ status: "review", hold: null })).toBe(true);
    for (const status of ["backlog", "planned", "done"]) expect(goesAtPick({ status })).toBe(false);
    expect(goesAtPick({ status: "in_progress", hold: { machineId: "engine" } })).toBe(false);
    expect(goesAtPick({ status: "in_progress", kind: "epic" })).toBe(false);
    expect(goesAtPick({ status: "in_progress", manual: true })).toBe(false);
    expect(goesAtPick({ status: "in_progress", archivedAt: "2026-11-01T00:00:00.000Z" })).toBe(false);
  });
});

describe("movesForCode (#234)", () => {
  it("moves a started code task, or one a machine holds, for a session that writes code", () => {
    expect(movesForCode({ status: "in_progress" })).toBe(true);
    expect(movesForCode({ status: "review" })).toBe(true);
    expect(movesForCode({ status: "backlog", hold: { machineId: "engine" } })).toBe(true);
    // Before it starts, Run on picks the machine.
    expect(movesForCode({ status: "planned" })).toBe(false);
    expect(movesForCode({ status: "in_progress", kind: "epic" })).toBe(false);
    expect(movesForCode({ status: "in_progress", manual: true })).toBe(false);
    expect(movesForCode({ status: "done", archivedAt: "2026-11-01T00:00:00Z" })).toBe(false);
  });

  it("finds the task's code with the machine that holds it, else the board", () => {
    expect(codeMachineOf({ hold: { machineId: "engine" } })).toBe("engine");
    expect(codeMachineOf({ hold: null })).toBeNull();
  });
});
