import type { LogbookEntry } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { describeEvent, type LogbookContext } from "./logbook.logic";
import { describeLinkInput, threadStatusPresentation, ticketLinkHref } from "./links.logic";
import { classifyLink, TICKET_SYSTEM_PRESETS } from "@repo/contracts";

const JIRA = { ...TICKET_SYSTEM_PRESETS[0]!.system, linkTemplate: "https://jira.example.com/browse/{key}" };

const ctx: LogbookContext = {
  steps: new Map([["s1", { label: "1.2", title: "Write migrations" }]]),
  projectTitle: (id) => (id === "p2" ? "storefront" : undefined),
};

const event = (type: string, payload: Record<string, unknown> = {}): LogbookEntry => ({
  id: 1,
  taskId: "t",
  at: "2026-01-01T00:00:00Z",
  actor: "claude-code",
  type,
  payload,
});

describe("describeEvent", () => {
  it("describes status moves with column labels", () => {
    expect(describeEvent(event("status_changed", { from: "backlog", to: "in_progress" }), ctx)).toEqual({
      icon: "status",
      text: "moved to In Progress",
      quote: null,
    });
  });

  it("describes a move with the project to another board, and the links it dropped", () => {
    expect(describeEvent(event("project_moved", { from: "Main", to: "Personal", fromNumber: 12 }), ctx)).toEqual({
      icon: "project",
      text: "moved this with its project from the board Main to Personal",
      quote: "It was #12 on Main, a number taken here.",
    });
    expect(describeEvent(event("project_moved", { from: "Main", to: "Personal", into: "shop" }), ctx).text).toBe(
      "moved this with its project from the board Main to Personal, into project shop",
    );
    expect(
      describeEvent(
        event("link_dropped", { kind: "blocked-by", task: 4, title: "Migration", board: "Main", sailOff: true }),
        ctx,
      ),
    ).toEqual({
      icon: "link",
      text: "dropped the link to #4 Migration on the board Main: this was blocked by it",
      quote: "Its Sail flag was turned off, since a blocker that isn't done is gone.",
    });
  });

  it("describes a task's own move to another board, and the epic it left", () => {
    const moved = { from: "Main", to: "Personal", into: "shop", alone: true };
    expect(describeEvent(event("project_moved", moved), ctx)).toEqual({
      icon: "project",
      text: "moved this from the board Main to Personal, into project shop",
      quote: null,
    });
    expect(
      describeEvent(event("project_moved", { ...moved, fromNumber: 12, sailOff: true, machineCleared: true }), ctx)
        .quote,
    ).toBe(
      "It was #12 on Main, a number taken here. Its Sail flag was turned off. It can't run on the machine it was set to here, so it follows the project's choice.",
    );
    expect(describeEvent(event("project_moved", { ...moved, fromNumber: 57, back: true }), ctx).quote).toBe(
      "It was #57 on Main, and has its old number here again.",
    );
    const left = (kind: string, board: string) =>
      describeEvent(event("link_dropped", { kind, task: 4, title: "Checkout", board }), ctx).text;
    expect(left("epic", "Main")).toBe("took this out of its epic #4 Checkout, which stayed on the board Main");
    expect(left("epic-task", "Personal")).toBe("took #4 Checkout out of this epic, as it moved to the board Personal");
  });

  it("describes label changes", () => {
    const text = (payload: Record<string, unknown>) => describeEvent(event("labels_changed", payload), ctx).text;
    expect(text({ added: ["ui", "bug"], removed: ["server"] })).toBe("added 2 labels ui, bug; removed server");
    expect(text({ added: [], removed: ["ui"] })).toBe("removed ui");
    expect(text({})).toBe("changed the labels");
  });

  it("describes relation changes from either side", () => {
    const text = (type: string) => describeEvent(event(type, { task: 4, title: "Migration" }), ctx).text;
    expect(text("blocker_added")).toBe("made this blocked by #4 Migration");
    expect(text("blocks_added")).toBe("made this block #4 Migration");
    expect(text("blocker_removed")).toBe("removed #4 Migration as a blocker");
    expect(text("blocked_deleted")).toBe("deleted #4 Migration, which this blocked");
    expect(describeEvent(event("blocker_deleted", {}), ctx)).toEqual({
      icon: "delete",
      text: "deleted a task, which blocked this",
      quote: null,
    });
  });

  it("describes suggested model changes", () => {
    const line = (payload: Record<string, unknown>) => describeEvent(event("suggested_model_changed", payload), ctx);
    expect(line({ tier: "deep", reason: "Migration" })).toMatchObject({
      text: "suggested the deep model tier",
      quote: "Migration",
    });
    expect(line({ tier: null, reason: null })).toMatchObject({ text: "cleared the suggested model", quote: null });
  });

  it("describes the approval gate", () => {
    const text = (type: string, payload?: Record<string, unknown>) => describeEvent(event(type, payload), ctx).text;
    expect(text("approved", { how: "start" })).toBe("approved this by starting it");
    expect(text("approved", { how: "spoken" })).toBe("approved this with your spoken yes");
    const passedOn = event("approved", { how: "passed_on", agent: "Claude Code", machine: "shuttle" });
    expect(describeEvent(passedOn, ctx)).toMatchObject({
      text: "approved this with your yes, passed on by Claude Code on shuttle",
    });
    expect(text("approval_cancelled")).toBe("changed this, so approve it again");
    expect(text("approved", { how: "sail" })).toBe("approved this by turning Sail on");
    expect(text("approved", { how: "planned" })).toBe("approved this by moving it to Planned");
    expect(text("approval_cancelled", { reason: "revoked" })).toBe(
      "revoked the credential of the machine whose trust approved this, so approve it again",
    );
    expect(text("approval_cancelled", { reason: "trust" })).toBe(
      "trusts the machine that approved this less now, so approve it again",
    );
  });

  it("describes the local review loop", () => {
    const text = (type: string, payload: Record<string, unknown>) => describeEvent(event(type, payload), ctx);
    expect(text("review_opened", { round: 1, trigger: "move" }).text).toBe("opened review round 1 (moved to Review)");
    expect(text("review_submitted", { round: 2, findings: { blocking: 1, major: 0, nit: 2 } })).toMatchObject({
      icon: "review_findings",
      text: "reviewed round 2: 1 blocking, 2 nit",
    });
    expect(text("review_submitted", { round: 3, findings: { blocking: 0 } }).icon).toBe("review_clean");
    expect(text("attention_requested", { message: "Review the plans" })).toMatchObject({
      text: "asked for your attention",
      quote: "Review the plans",
    });
    expect(text("attention_cleared", { requestedBy: "claude-code" }).text).toBe("cleared the request for attention");
    expect(text("attention_dismissed", { flags: ["Thread failed"] })).toMatchObject({
      text: "dismissed a flag",
      quote: "Thread failed",
    });
    expect(text("attention_restored", { flags: ["Thread failed", "#7 checks failing"] })).toMatchObject({
      text: "restored 2 flags",
      quote: "Thread failed\n#7 checks failing",
    });
    expect(text("finding_resolved", { finding: "R1.2", status: "wont_fix", note: "By design" })).toEqual({
      icon: "review",
      text: "marked R1.2 won't fix",
      quote: "By design",
    });
    expect(text("finding_resolved", { finding: "R1.2", status: "open" }).text).toBe("reopened R1.2");
    expect(text("review_status", { round: 1, status: "failed", error: "CLI not found" })).toMatchObject({
      icon: "step_blocked",
      quote: "CLI not found",
    });
  });

  it("describes closing and reopening", () => {
    const text = (type: string, payload: Record<string, unknown>) => describeEvent(event(type, payload), ctx).text;
    expect(text("closed", { resolution: "completed", byTask: 4 })).toBe("closed this as done by #4");
    expect(text("closed", { resolution: "duplicate", byTask: 4 })).toBe("closed this as a duplicate of #4");
    expect(text("closed", { resolution: "wont_do" })).toBe("closed this as won't do");
    expect(text("closed", { resolution: "wont_do", withEpic: 3 })).toBe("closed this as won't do with its epic #3");
    expect(text("closed", { resolution: "wont_do", abandonedBranch: "epic/3-x" })).toBe(
      "closed this as won't do, leaving its branch epic/3-x unmerged",
    );
    expect(
      text("status_changed", { from: "done", to: "in_progress", clearedResolution: "wont_do", fromChildren: true }),
    ).toBe("reopened as one of its tasks is open again and moved to In Progress");
    expect(text("status_changed", { from: "done", to: "done", clearedResolution: "wont_do" })).toBe("reopened this");
    expect(text("status_changed", { from: "done", to: "backlog", clearedResolution: "wont_do" })).toBe(
      "reopened this and moved to Backlog",
    );
    expect(text("status_changed", { from: "review", to: "done", mergedPr: "acme/app#12" })).toBe(
      "moved to Done when acme/app#12 merged",
    );
  });

  it("names steps by their current index label, falling back to the logged title", () => {
    expect(
      describeEvent(event("step_updated", { stepId: "s1", title: "old", from: "in_progress", to: "done" }), ctx).text,
    ).toBe("completed 1.2 Write migrations");
    expect(
      describeEvent(event("step_updated", { stepId: "gone", title: "Old step", to: "in_progress" }), ctx).text,
    ).toBe("started Old step");
    expect(describeEvent(event("step_updated", { stepId: "s1", title: "x" }), ctx).text).toBe(
      "edited 1.2 Write migrations",
    );
  });

  it("quotes notes and summarises plans", () => {
    expect(describeEvent(event("note", { text: "Handover: tests pass" }), ctx)).toMatchObject({
      icon: "note",
      quote: "Handover: tests pass",
    });
    expect(describeEvent(event("plan_set", { phases: 2, steps: 1 }), ctx).text).toBe("set the plan (2 phases, 1 step)");
    expect(describeEvent(event("plan_set", { phases: 1, steps: 1, deleted: ["1.1 a", "1.2 b"] }), ctx)).toMatchObject({
      text: "set the plan (1 phase, 1 step)",
      quote: "Deleted 2 steps:\n\n- 1.1 a\n- 1.2 b",
    });
    expect(describeEvent(event("moved_project", { to: "p2" }), ctx).text).toBe("moved to project storefront");
    expect(describeEvent(event("archived"), ctx).text).toBe("archived this");
    expect(describeEvent(event("archived", { withEpic: 12 }), ctx).text).toBe("archived this with epic #12");
    expect(describeEvent(event("unarchived", { withEpic: 12 }), ctx).text).toBe("unarchived this with epic #12");
    expect(describeEvent(event("unarchived", { becauseTask: 7, reopened: true }), ctx).text).toBe(
      "unarchived this because #7 was reopened",
    );
    expect(describeEvent(event("unarchived", { becauseTask: 7, reopened: false }), ctx).text).toBe(
      "unarchived this because #7 was unarchived",
    );
    expect(describeEvent(event("updated", { fields: ["title", "planContext"] }), ctx).text).toBe(
      "edited the title, plan context",
    );
    expect(describeEvent(event("updated", { fields: ["autoReview", "reviewModel"] }), ctx).text).toBe(
      "edited the auto-review setting, reviewer model",
    );
    expect(describeEvent(event("updated", { fields: ["operationModels", "prReviewers"] }), ctx).text).toBe(
      "edited the Sail models, PR reviewers",
    );
    expect(describeEvent(event("updated", { fields: ["autoMerge", "mockupFirst"] }), ctx).text).toBe(
      "edited the Check with me setting",
    );
  });

  it("falls back to the event name for unknown types", () => {
    expect(describeEvent(event("something_new"), ctx)).toEqual({ icon: "other", text: "something new", quote: null });
  });
});

describe("links logic", () => {
  it("previews the detected link kind", () => {
    expect(describeLinkInput(classifyLink("https://github.com/acme/app/pull/12"))?.label).toBe(
      "Pull request acme/app#12",
    );
    const ticketSystems = [JIRA];
    expect(describeLinkInput(classifyLink("ABC-12", { ticketSystems }), ticketSystems)?.label).toBe("Jira ABC-12");
    expect(describeLinkInput(classifyLink("ABC-12"))).toBeNull();
    expect(describeLinkInput(classifyLink("https://www.example.com/x"))?.label).toBe("Link to example.com");
    expect(describeLinkInput(classifyLink("not a link"))).toBeNull();
  });

  it("builds ticket hrefs from the stored URL or the system's link template", () => {
    const base = {
      id: "l",
      taskId: "t",
      label: null,
      syncedAt: null,
      createdAt: "",
      kind: "ticket" as const,
      ref: { system: "jira", key: "ABC-1" },
    };
    expect(ticketLinkHref({ ...base, url: "ABC-1" }, [JIRA])).toBe("https://jira.example.com/browse/ABC-1");
    expect(ticketLinkHref({ ...base, url: "ABC-1" }, [])).toBeNull();
    expect(ticketLinkHref({ ...base, url: "https://j.example.com/browse/ABC-1" }, null)).toBe(
      "https://j.example.com/browse/ABC-1",
    );
  });

  it("hides idle thread status", () => {
    expect(threadStatusPresentation("idle")).toBeNull();
    expect(threadStatusPresentation("input")?.label).toBe("Awaiting Input");
  });
});

describe("a task a machine holds", () => {
  const text = (type: string, payload: Record<string, unknown>) => describeEvent(event(type, payload), ctx).text;

  it("says where it went and how it came back", () => {
    expect(text("handed_over", { machine: "engine" })).toBe(
      "handed this to engine, which orders its changes from here",
    );
    expect(text("released", { machine: "engine" })).toBe("took this back from engine");
    expect(text("released", { machine: "engine", forced: true })).toBe(
      "took this back from engine without waiting for it",
    );
    expect(text("released", { machine: "engine", lost: true })).toBe("took this back: engine no longer has it");
  });

  it("says which machine was picked for a task on Any machine, and why", () => {
    expect(text("machine_picked", { machine: "engine", reason: "the most free slots (3)", again: false })).toBe(
      "picked engine: the most free slots (3)",
    );
    expect(
      text("machine_picked", { machine: "devbox", reason: "the only machine that can take it", again: true }),
    ).toBe("picked devbox instead: the only machine that can take it");
    expect(text("machine_go_ahead", { machine: "engine" })).toBe("told engine it may start this");
    expect(text("machine_pick_lost", { machine: "engine" })).toBe(
      "lost contact with engine before it started this, and took it back to pick another",
    );
  });

  it("says what became of a machine that went away, in full", () => {
    expect(text("machine_disconnected", { machine: "engine", sailOff: true })).toBe(
      "lost contact with engine and turned Sail off for this",
    );
    expect(text("machine_disconnected", { machine: "engine", sailOff: false })).toBe("lost contact with engine");
    expect(text("machine_reconnected", { machine: "engine" })).toBe("reached engine again");
    expect(text("machine_replaced", { machine: "engine", started: false, branch: null, sailOff: false })).toBe(
      "replaced engine with a new install: this is set to run there",
    );
    expect(text("machine_replaced", { machine: "engine", started: false, branch: null, sailOff: true })).toBe(
      "replaced engine with a new install and turned Sail off for this: this is set to run there",
    );
    expect(text("machine_replaced", { machine: "engine", started: true, branch: "fix/1", sailOff: true })).toBe(
      "replaced engine with a new install and turned Sail off for this: this goes on there from what was last pushed to fix/1",
    );
    expect(text("reassigned", { from: "engine", to: "laptop" })).toBe("reassigned this from engine to laptop");
    const late = {
      machine: "engine",
      changes: [{ what: "moved it from in_progress to review" }, { what: "wrote a note", text: "One\n\nTwo" }],
    };
    expect(describeEvent(event("late_update_refused", late), ctx)).toMatchObject({
      text: "didn't apply what engine did after it lost this",
      quote: "- moved it from in_progress to review\n- wrote a note:\n\n  One\n\n  Two",
    });
    const gaveUp = {
      machine: "engine",
      stopped: ["Review locally"],
      left: [],
      pushed: [{ branch: "feat", count: 3, commits: [{ sha: "abcdef1234", subject: "wip" }] }],
      kept: [{ path: "/w/a", branch: "feat", why: "uncommitted", detail: "it was in the middle of a merge" }],
    };
    expect(describeEvent(event("machine_gave_up", gaveUp), ctx).quote).toBe(
      [
        "- Stopped Review locally",
        "- Pushed 3 commits to `feat`",
        "  - `abcdef1` wip",
        "  - and 2 more",
        "- Not pushed, still in `/w/a`: it was in the middle of a merge",
      ].join("\n"),
    );
    expect(text("machine_gave_up", { ...gaveUp, stays: true })).toBe(
      "stopped the work on engine for a reassign that failed, so this stays there",
    );
    expect(text("branch_forked", { machine: "engine", branch: "feat-laptop", from: "feat", base: "abcdef1234" })).toBe(
      "forked feat-laptop from feat at abcdef1",
    );
    expect(text("branch_forked", { machine: "engine", branch: null, from: null, base: null })).toBe(
      "found nothing pushed by engine to go on from, so this starts on a new branch",
    );
  });

  it("says a finished task came back by itself, naming the worktrees the machine kept", () => {
    expect(text("released", { machine: "engine", handedBack: "done", kept: [] })).toBe("handed this back: done");
    expect(text("released", { machine: "engine", handedBack: "wont_do", kept: [] })).toBe("handed this back: won't do");
    expect(
      text("released", {
        machine: "engine",
        handedBack: "wont_do",
        kept: [{ path: "/w/app/7-aaaa", why: "unpushed" }],
      }),
    ).toBe("handed this back: won't do. Kept 1 worktree there with work not pushed: /w/app/7-aaaa");
    expect(
      text("released", {
        machine: "engine",
        handedBack: "archived",
        kept: [
          { path: "/w/a", why: "dirty" },
          { path: "/w/b", why: "unpushed" },
        ],
      }),
    ).toBe("handed this back: archived. Kept 2 worktrees there with work not pushed: /w/a, /w/b");
  });

  it("says what waits for the machine holding the task, what was cancelled, and why one couldn't be done", () => {
    expect(text("intent_waiting", { action: "archive", machine: "engine" })).toBe(
      "asked to archive this once engine gives it back",
    );
    expect(text("intent_waiting", { action: "move_project", machine: "engine", to: "p2" })).toBe(
      "asked to move this to project storefront once engine gives it back",
    );
    expect(text("intent_waiting", { action: "delete", machine: "engine", tasks: ["#3", "#E5"] })).toBe(
      "asked to delete this once engine gives #3, #E5 back",
    );
    expect(text("intent_cancelled", { action: "move_project" })).toBe("cancelled the move waiting for its machine");
    expect(text("intent_waiting", { action: "delete_project", machine: "engine", project: "p2" })).toBe(
      "asked to delete project storefront once engine gives it back",
    );
    expect(text("intent_waiting", { action: "archive_project", machine: "engine", project: "gone" })).toBe(
      "asked to archive its project once engine gives it back",
    );
    expect(text("intent_cancelled", { action: "archive_project", project: "p2" })).toBe(
      "cancelled the project archive waiting for its machine",
    );
    const failed = describeEvent(
      event("intent_failed", { action: "archive", reason: "Epic #4 still has open tasks (#6)" }),
      ctx,
    );
    expect(failed.text).toBe("couldn't archive this once it was back");
    expect(failed.quote).toBe("Epic #4 still has open tasks (#6)");
  });

  it("names tasks a machine numbered", () => {
    expect(text("renumbered", { from: "E7", machine: "engine" })).toBe("gave this a new number: #E7 was taken");
    expect(text("blocker_added", { task: "E7", title: "Made away" })).toContain("#E7");
  });
});
