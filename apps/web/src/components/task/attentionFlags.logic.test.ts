import { describe, expect, it } from "vitest";

import {
  flagSection,
  flagText,
  handOverLinkId,
  machineNote,
  notMergingLinkId,
  prFlags,
  stripFlags,
} from "./attentionFlags.logic";

describe("stripFlags", () => {
  it("leaves the agent's request and a failed import to their own callouts", () => {
    const kinds = ["agent_request", "session_failed", "import_failed", "pr_conflict"] as const;
    expect(stripFlags(kinds.map((kind) => ({ kind }))).map((r) => r.kind)).toEqual(["session_failed", "pr_conflict"]);
  });

  it("leaves choosing a machine to its own row", () => {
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

describe("handOverLinkId", () => {
  const prs = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const on = (id: string, kind: "pr_conflict" | "pr_checks_failing" | "pr_changes_requested") => ({
    kind,
    key: `pr:${id}:x`,
  });

  it.each(["pr_conflict", "pr_checks_failing"] as const)("offers it on the pull request with %s", (kind) => {
    expect(handOverLinkId([on("b", kind)], prs)).toBe("b");
  });

  it("offers it once, on the first stuck one", () => {
    expect(handOverLinkId([on("c", "pr_conflict"), on("b", "pr_checks_failing")], prs)).toBe("b");
  });

  it("offers nothing for what a machine isn't asked to fix", () => {
    expect(handOverLinkId([on("a", "pr_changes_requested")], prs)).toBeNull();
    expect(handOverLinkId([{ kind: "session_failed", key: "link:a" }], prs)).toBeNull();
  });
});

describe("notMergingLinkId", () => {
  const live = [
    { id: "a", ref: { number: 7 } },
    { id: "b", ref: { number: 8 } },
  ];
  const because = (reason: string) => ({ reason, setting: null });
  const failing = (id: string) => ({ kind: "pr_checks_failing" as const, key: `pr:${id}:checks` });

  it("says nothing a flag on the pull request already says", () => {
    expect(notMergingLinkId(because("its checks are failing"), [failing("a")], live)).toBeNull();
    expect(notMergingLinkId(because("its checks are failing"), [failing("b")], live)).toBeNull();
    expect(
      notMergingLinkId(because("PR #8 conflicts with main"), [{ kind: "pr_conflict", key: "pr:b:conflict" }], live),
    ).toBeNull();
    expect(
      notMergingLinkId(
        because("a reviewer requested changes on PR #7"),
        [{ kind: "pr_changes_requested", key: "pr:a:changes" }],
        live,
      ),
    ).toBeNull();
  });

  it("says what else is in the way beside a flag", () => {
    const wrongBase = because("PR #7 goes into dev, but the task's target branch is main. Change its base to that");
    expect(notMergingLinkId(wrongBase, [failing("a")], live)).toBe("a");
    expect(notMergingLinkId(because("its local review is still going"), [failing("a")], live)).toBe("a");
    expect(notMergingLinkId(because("PR #7 conflicts with main"), [failing("a")], live)).toBe("a");
  });

  it("says it on the pull request it names, and one for the whole task once", () => {
    expect(notMergingLinkId(because("PR #8 goes into dev"), [failing("a")], live)).toBe("b");
    expect(notMergingLinkId(because("it has 2 open pull requests linked"), [failing("b")], live)).toBe("a");
    expect(notMergingLinkId({ reason: "Sail is paused", setting: "pause_sail" }, [], live)).toBe("a");
  });

  it("says it again once the flag is dismissed, and nothing with no open pull request", () => {
    expect(notMergingLinkId(because("its checks are failing"), [], live)).toBe("a");
    expect(notMergingLinkId(because("PR #7 was closed"), [], [])).toBeNull();
  });
});

describe("machineNote", () => {
  const flag = { kind: "choose_machine" as const, key: "machine" };
  const choose = { kind: "choose" as const, title: "Choose a machine", detail: "No machine is connected yet" };

  it("says a machine has to be chosen, flagged or not", () => {
    expect(machineNote(choose, [])).toEqual({
      title: "Choose a machine",
      detail: "No machine is connected yet",
      choose: true,
      flag: null,
    });
    expect(machineNote(choose, [flag])).toMatchObject({ detail: "No machine is connected yet", flag });
  });

  it("shows a standing flag when nothing else is known", () => {
    expect(machineNote(null, [flag])).toMatchObject({ title: "Choose a machine", choose: true, flag });
    expect(machineNote(null, [])).toBeNull();
  });

  it("says what it waits for", () => {
    const waiting = { kind: "no-machine" as const, title: "Waiting for a machine", detail: "None has room" };
    expect(machineNote(waiting, [])).toMatchObject({ title: "Waiting for a machine", choose: false });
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
