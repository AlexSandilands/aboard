import { describe, expect, it } from "vitest";

import { flagSection, flagText, prFlags, stripFlags } from "./attentionFlags.logic";

describe("stripFlags", () => {
  it("leaves the agent's request and a failed import to their own callouts", () => {
    const kinds = ["agent_request", "session_failed", "import_failed", "pr_conflict"] as const;
    expect(stripFlags(kinds.map((kind) => ({ kind }))).map((r) => r.kind)).toEqual(["session_failed", "pr_conflict"]);
  });

  // code-web-astra R5: the card and the sidebar say Choose a machine, and the panel's Run on is where to do it.
  it("leaves choosing a machine to the Run on chip", () => {
    expect(stripFlags([{ kind: "choose_machine" as const }])).toEqual([]);
  });
});

describe("prFlags", () => {
  it("gives a pull request its own flags, not another's", () => {
    const flags = [
      { kind: "pr_checks_failing", key: "pr:a:checks" },
      { kind: "pr_conflict", key: "pr:b:conflict" },
      { kind: "session_failed", key: "session:a" },
    ] as const;
    expect(prFlags(flags, "a")).toEqual([flags[0]]);
    expect(prFlags(flags, "b")).toEqual([flags[1]]);
  });
});

describe("flagSection", () => {
  it("names the section a flag comes from", () => {
    expect(flagSection("session_failed")).toBe("Sessions");
    expect(flagSection("pr_checks_failing")).toBe("Pull request");
    expect(flagSection("blocked_step")).toBe("Plan");
    expect(flagSection("agent_request")).toBeNull();
  });
});

describe("flagText", () => {
  it("heads a flag with where it comes from", () => {
    expect(flagText({ kind: "blocked_step", message: "Waiting for a key" })).toEqual({
      name: "Plan",
      message: "Waiting for a key",
    });
  });

  it("names the automation of a Sail flag in the heading", () => {
    expect(flagText({ kind: "sail", message: "Review PRs: it timed out" })).toEqual({
      name: "Sail · Review PRs",
      message: "It timed out",
    });
    expect(flagText({ kind: "sail", message: "It timed out" })).toEqual({ name: "Sail", message: "It timed out" });
  });

  it("makes a flag from nowhere in particular its own heading", () => {
    expect(flagText({ kind: "agent_request", message: "Please look" })).toEqual({ name: "Please look", message: null });
  });
});
