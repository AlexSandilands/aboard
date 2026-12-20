import { describe, expect, it } from "vitest";
import { approvingFrom, approvingWith } from "./approvals.ts";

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
