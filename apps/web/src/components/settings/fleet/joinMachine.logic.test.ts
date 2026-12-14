import type { JoinCodeStatus, Machine, TaskHold, TaskStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  addMachineWays,
  canJoinAt,
  connectCommand,
  countdown,
  joinStep,
  joinUrlFrom,
  replacedTasks,
} from "./joinMachine.logic";

const status = (over: Partial<JoinCodeStatus> = {}): JoinCodeStatus => ({
  id: "c1",
  state: "waiting",
  expiresAt: "2026-12-15T10:10:00.000Z",
  machine: null,
  ...over,
});
const engine = { id: "m1", name: "engine" } as Machine;

describe("the ways to add a machine", () => {
  it("offers a board in the cloud the one way that works there, and a board at home all three", () => {
    expect(addMachineWays(true)).toEqual(["machine"]);
    expect(addMachineWays(false)).toEqual(["ssh", "code", "machine"]);
  });
});

describe("what became of a code", () => {
  const step = (s: JoinCodeStatus | null, machines: Machine[] = []) => joinStep({ status: s, gone: false }, machines);

  it("waits until somebody uses it, and before it was first read", () => {
    expect(step(null)).toEqual({ kind: "waiting" });
    expect(step(status())).toEqual({ kind: "waiting" });
  });

  it("names who is connecting, then who joined", () => {
    const machine = { name: "engine", id: null, again: false };
    expect(step(status({ state: "taken", machine }))).toEqual({ kind: "taken", name: "engine" });
    const joined = status({ state: "joined", machine: { ...machine, id: "m1" } });
    expect(step(joined, [engine])).toEqual({ kind: "joined", name: "engine", again: false, machine: engine });
    // Renamed on its card meanwhile.
    expect(step(joined, [{ ...engine, name: "big one" }])).toMatchObject({ name: "big one" });
    // The Fleet hasn't been read again yet, or it was removed there.
    expect(step(joined)).toEqual({ kind: "joined", name: "engine", again: false, machine: null });
  });

  it("says why a code is no good any more", () => {
    expect(step(status({ state: "expired" }))).toMatchObject({
      kind: "ended",
      text: expect.stringContaining("expired"),
    });
    expect(step(status({ state: "cancelled" }))).toMatchObject({ kind: "ended" });
    // The last answer still said waiting.
    expect(joinStep({ status: status(), gone: true }, [])).toMatchObject({
      kind: "ended",
      text: expect.stringContaining("restarted"),
    });
  });
});

describe("the connect command", () => {
  it("counts down to when the code expires", () => {
    const at = (time: string) => countdown("2026-12-15T10:10:00.000Z", new Date(`2026-12-15T${time}Z`));
    expect(at("10:00:00.000")).toBe("10:00");
    expect(at("10:00:19.500")).toBe("9:41");
    expect(at("10:09:55.000")).toBe("0:05");
    expect(at("10:30:00.000")).toBe("0:00");
  });

  it("takes the address as typed", () => {
    expect(joinUrlFrom(" https://board.example.com/settings ")).toBe("https://board.example.com");
    expect(joinUrlFrom("100.101.102.103:4317")).toBe("http://100.101.102.103:4317");
    expect(joinUrlFrom("")).toBeNull();
    expect(connectCommand("https://board.example.com", "K7P4-9QXM")).toMatch(
      /-server connect https:\/\/board\.example\.com K7P4-9QXM$/,
    );
  });

  it("needs a board that answers there: one that listens, or https in front of it", () => {
    const url = "http://100.101.102.103:4317";
    expect(canJoinAt(url, { url, listens: true })).toBe(true);
    expect(canJoinAt(url, { url, listens: false })).toBe(false);
    expect(canJoinAt("https://board.example.com", { url, listens: false })).toBe(true);
    expect(canJoinAt(null, { url: null, listens: true })).toBe(false);
  });
});

describe("the tasks of a machine being replaced", () => {
  it("tells those that go on there from those that come back", () => {
    const task = (id: string, taskStatus: TaskStatus, machineId: string | null = "m1") => ({
      id,
      status: taskStatus,
      hold: machineId ? ({ machineId } as TaskHold) : null,
    });
    const tasks = [
      task("a", "planned"),
      task("b", "in_progress"),
      task("c", "review"),
      task("d", "done"),
      task("e", "in_progress", "m2"),
      task("f", "planned", null),
    ];
    const { started, planned } = replacedTasks(tasks, "m1");
    expect(started.map((t) => t.id)).toEqual(["b", "c"]);
    expect(planned.map((t) => t.id)).toEqual(["a"]);
  });
});
