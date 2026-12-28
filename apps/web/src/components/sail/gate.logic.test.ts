import type { TaskApproval, TaskGate, TaskOrigin, TaskStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { gateNotice } from "./gate.logic";

const AT = "2026-01-01T00:00:00.000Z";
const origin = (over: Partial<TaskOrigin> = {}): TaskOrigin => ({
  kind: "client",
  id: "d1",
  name: "laptop",
  cameFrom: null,
  ...over,
});
const owner = origin({ kind: "owner", id: "d0", name: "Browser" });
const notice = (
  gate: TaskGate | undefined,
  over: { kind?: "task" | "epic"; manual?: boolean; sail?: boolean | null; status?: TaskStatus } = {},
) => gateNotice({ kind: "task", manual: false, ...over, ...(gate ? { gate } : {}) });
const approval = (how: TaskApproval["how"], by: TaskApproval["by"] = null): TaskApproval => ({
  how,
  by,
  at: AT,
  trust: null,
});

describe("gateNotice", () => {
  it("says where a task that needs approval came from, and how to approve it", () => {
    expect(notice({ origin: origin(), approval: null, needed: true, version: "v1" })).toEqual({
      needed: true,
      text: "Added by the agent or app laptop. Nothing starts on it until you approve it: turn Sail on for it, move it to Planned, or start a thread from the hand-off menu.",
      listed: false,
    });
    const text = (from: TaskGate["origin"]) =>
      notice({ origin: from, approval: null, needed: true, version: "v1" })?.text;
    expect(text(origin({ cameFrom: "email" }))).toContain("Added by the agent or app laptop, from an email.");
    expect(text(owner)).toContain("You added this, and someone else changed it since you approved it.");
    expect(text({ ...owner, cameFrom: "email" })).toContain("Added by you, from an email.");
    expect(text(null)).toContain("Not approved yet.");
    // It keeps the approval it had, which is for another text.
    expect(notice({ origin: owner, approval: approval("own"), needed: true, version: "v1" })?.text).toContain(
      "Someone else changed it since you approved it. Nothing starts on it",
    );
  });

  it("says a flag or a move that didn't approve it, and what does", () => {
    const waiting = { origin: origin(), approval: null, needed: true, version: "v1" };
    // It is in the list the owner says yes to, which its section links to.
    const flagged = notice(waiting, { sail: true, status: "planned" });
    expect(flagged).toMatchObject({ needed: true, listed: true });
    expect(flagged?.text).toContain("Sail is on for it, but that didn't approve it");
    expect(flagged?.text).toContain("Say yes to it with the others that wait");
    expect(flagged?.text).not.toContain("off and on again");
    // Before it is planned, or once an agent took it further, it isn't.
    for (const status of ["backlog", "in_progress"] as const) {
      const elsewhere = notice(waiting, { sail: true, status });
      expect(elsewhere).toMatchObject({ listed: false });
      expect(elsewhere?.text).toContain("Turn Sail off and on again");
    }
    const planned = notice(waiting, { sail: null, status: "planned" })?.text;
    expect(planned).toContain("It is in Planned, but that didn't approve it");
    expect(planned).toContain("Turn Sail on for it");
    expect(notice(waiting, { sail: false, status: "backlog" })?.text).toContain("move it to Planned");
  });

  it("says that a task an agent took past Planned isn't merged either, and how to allow it", () => {
    const waiting = { origin: origin(), approval: null, needed: true, version: "v1" };
    expect(notice(waiting, { status: "review" })?.text).toBe(
      "Added by the agent or app laptop. Nothing starts on it, and Sail doesn't merge it, until you approve it: turn " +
        "on “Sail may start it”, or start a thread from the hand-off menu.",
    );
    const engine = origin({ kind: "runner", id: "m1", name: "engine" });
    const trust = { machineId: "m1", deviceId: "dv1", level: "trusted" as const };
    const trusted = {
      origin: engine,
      approval: { ...approval("trusted", engine), trust },
      needed: false,
      version: "v1",
    };
    expect(notice(trusted, { status: "review" })).toMatchObject({
      go: "Nothing starts on it, and Sail doesn't merge it, until you turn on “Sail may start it” or start a thread from the hand-off menu.",
    });
    expect(notice(trusted, { status: "review", sail: true })).toMatchObject({
      go: expect.stringContaining("until you turn “Sail may start it” off and on again"),
    });
    expect(notice(trusted, { status: "done" })).toMatchObject({ go: null });
  });

  it("says how and when an approved one was approved", () => {
    const claude = origin({ kind: "connector", id: "d2", name: "Claude" });
    expect(notice({ origin: claude, approval: approval("spoken", claude), needed: false, version: null })).toEqual({
      needed: false,
      text: "Added by the connector Claude. Approved by you, with a spoken yes to Claude",
      at: AT,
      go: null,
    });
    const text = (from: TaskGate["origin"], how: TaskApproval["how"]) =>
      notice({ origin: from, approval: approval(how), needed: false, version: null })?.text;
    expect(text(origin(), "start")).toBe(
      "Added by the agent or app laptop. Approved by you, starting a thread on the board",
    );
    expect(text(owner, "own")).toBe("Approved when you created it");
    expect(text(null, "before_gate")).toBe("Approved before the approval gate");
    expect(text(origin(), "sail")).toBe("Added by the agent or app laptop. Approved by you, turning Sail on");
    expect(text(origin(), "planned")).toBe("Added by the agent or app laptop. Approved by you, moving it to Planned");
    const engine = origin({ kind: "runner", id: "m1", name: "engine" });
    const trusted = (level: "trusted" | "full") =>
      notice({
        origin: engine,
        approval: {
          how: "trusted",
          by: engine,
          at: AT,
          trust: { machineId: "m1", deviceId: "dv1", level },
        },
        needed: false,
        version: null,
      });
    expect(trusted("trusted")).toMatchObject({
      text: "Added by an agent on engine. Approved because you trust engine",
      go: "Nothing starts on it until you move it to Planned or start a thread from the hand-off menu.",
    });
    expect(trusted("full")).toMatchObject({
      text: "Added by an agent on engine. Approved because you let tasks from engine start by themselves",
      go: null,
    });
  });

  it("says nothing for a task with no gate, or one the gate doesn't hold", () => {
    const waiting = { origin: origin(), approval: null, needed: true, version: "v1" };
    expect(notice(undefined)).toBeNull();
    expect(notice(waiting, { kind: "epic" })).toBeNull();
    expect(notice(waiting, { manual: true })).toBeNull();
    expect(notice({ ...waiting, needed: false, version: null })).toBeNull();
  });
});
