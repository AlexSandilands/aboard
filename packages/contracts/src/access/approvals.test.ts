import { describe, expect, it } from "vitest";
import {
  approvalText,
  approvingFrom,
  approvingWith,
  waitsToStart,
  type TaskApproval,
  type TaskGate,
  yesPassedOn,
} from "./approvals.ts";

describe("approvingFrom", () => {
  it("follows the machine a dialog shows, and never a text changed since it opened", () => {
    expect(approvingFrom("read.engine", "read.engine")).toBe("read.engine");
    expect(approvingFrom("read.engine", "read.bridge")).toBe("read.bridge");
    // Edited by an agent, with the machine as it was, picked by the owner or set by the agent.
    expect(approvingFrom("read.engine", "other.engine")).toBe("read.engine");
    expect(approvingFrom("read.engine", "other.bridge")).toBe("read.bridge");
  });

  it("sends what was read when the task was approved meanwhile, and nothing for one that wasn't waiting", () => {
    expect(approvingFrom("read.engine", null)).toBe("read.engine");
    expect(approvingFrom(null, null)).toBeUndefined();
    expect(approvingFrom(null, "other.engine")).toBeUndefined();
    expect(approvingFrom(undefined, undefined)).toBeUndefined();
  });
});

describe("approvingWith", () => {
  it("sends the version the owner saw, and nothing for a task with nothing to approve", () => {
    expect(approvingWith({ gate: { version: "text.engine" } })).toEqual({
      approving: "text.engine",
    });
    expect(approvingWith({ gate: { version: null } })).toEqual({});
    expect(approvingWith({ gate: null })).toEqual({});
    expect(approvingWith({})).toEqual({});
  });
});

describe("waitsToStart", () => {
  const approval = (how: TaskApproval["how"]): TaskApproval => ({ how, by: null, at: "2026-01-01", trust: null });
  const gate = (over: Partial<TaskGate> = {}): TaskGate => ({
    origin: null,
    approval: null,
    needed: true,
    version: "text.engine",
    ...over,
  });
  const task = {
    kind: "task" as const,
    manual: false,
    status: "planned" as const,
    archivedAt: null,
    sail: true,
    gate: gate(),
  };

  it("is a planned task Sail is on for that the owner hasn't approved", () => {
    expect(waitsToStart(task)).toBe(true);
    // It changed after a yes: the approval is gone, or is for another text.
    expect(waitsToStart({ ...task, gate: gate({ approval: approval("sail") }) })).toBe(true);
  });

  it("isn't one that is approved, or on a board without the gate", () => {
    const approved = gate({ approval: approval("sail"), needed: false, version: null });
    expect(waitsToStart({ ...task, gate: approved })).toBe(false);
    expect(waitsToStart({ ...task, gate: undefined })).toBe(false);
  });

  it("isn't one nobody asked to start", () => {
    expect(waitsToStart({ ...task, sail: null })).toBe(false);
    expect(waitsToStart({ ...task, sail: false })).toBe(false);
  });

  it("isn't one in Backlog, or past Planned", () => {
    for (const status of ["backlog", "in_progress", "review", "done"] as const) {
      expect(waitsToStart({ ...task, status })).toBe(false);
    }
  });

  it("isn't an epic, a manual task or an archived one", () => {
    expect(waitsToStart({ ...task, kind: "epic" })).toBe(false);
    expect(waitsToStart({ ...task, manual: true })).toBe(false);
    expect(waitsToStart({ ...task, archivedAt: "2026-01-02" })).toBe(false);
  });
});

describe("a yes passed on", () => {
  const approval = { how: "passed_on", by: { kind: "runner", id: "m1", name: "shuttle" }, trust: null } as const;

  it("names the agent and its machine, to the owner and to an agent", () => {
    const named = { ...approval, agent: "Claude Code" };
    expect(approvalText(named)).toBe("with your yes, passed on by Claude Code on shuttle");
    expect(approvalText(named, "the user")).toBe("with the user's yes, passed on by Claude Code on shuttle");
    expect(approvalText(approval)).toBe("with your yes, passed on by an agent on shuttle");
  });

  it("is the owner's own yes, as one through the connector is, and trust isn't", () => {
    expect((["passed_on", "spoken", "trusted", "own"] as const).map((how) => yesPassedOn({ how }))).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(yesPassedOn(null)).toBe(false);
  });
});
