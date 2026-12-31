import {
  attachmentToken,
  type AttentionReason,
  type TaskLink,
  type TaskRelation,
  type TaskReview,
  type TaskReviewSummary,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  currentNavId,
  firstLine,
  movePosition,
  navEntries,
  NO_RUNS,
  PR_ATTENTION,
  SECTION_ATTENTION,
  SECTION_IDS,
  sectionApplies,
  type SectionId,
  sectionAttention,
  summarizeSection,
  type SectionTask,
} from "./sections.logic";

const NOW = Date.parse("2026-10-15T12:00:00Z");

function task(patch: Partial<SectionTask> = {}): SectionTask {
  return {
    kind: "task",
    labels: [],
    suggestedModel: null,
    dueDate: null,
    gate: null,
    links: [],
    usage: null,
    blockedBy: [],
    blocks: [],
    attention: [],
    review: null,
    reviews: [],
    sail: null,
    autoReview: null,
    reviewModel: null,
    operationModels: {},
    autoMerge: null,
    priority: false,
    manual: false,
    resolution: null,
    status: "in_progress",
    phases: [],
    progress: { done: 0, total: 0 },
    currentStep: null,
    description: null,
    planContext: null,
    events: [],
    ...patch,
  };
}

const relation = (number: number, status: TaskRelation["status"]): TaskRelation => ({
  id: `t${number}`,
  number,
  title: `Task ${number}`,
  status,
  archived: false,
});
const link = { id: "l", kind: "url", url: "https://example.com" } as TaskLink;
const thread = { id: "t", kind: "t3_thread" } as TaskLink;
const session = { id: "s", kind: "agent_session" } as TaskLink;
const round = (statuses: Array<"open" | "fixed">) =>
  ({ findings: statuses.map((status) => ({ status })) }) as unknown as TaskReview;
const summary = (state: TaskReviewSummary["state"]): TaskReviewSummary => ({
  state,
  round: 1,
  maxRounds: 3,
  open: { blocking: 0, major: 0, minor: 0, nit: 0 },
  byBoard: false,
  verifiedOnPr: false,
});

const withScreenshots = (count: number): SectionTask["phases"] => {
  const notes = Array.from({ length: count }, (_, n) => attachmentToken(`00000000-0000-4000-8000-00000000000${n}`));
  return [{ steps: [{ title: "Screen capture", notes: notes.join(" ") }] }] as SectionTask["phases"];
};

describe("sectionApplies", () => {
  const applies = (id: SectionId, patch: Partial<SectionTask>, others = false, reviews = false) =>
    sectionApplies(id, task(patch), { ...NO_RUNS, others, reviews });

  it("leaves out an epic's plan and review, and its Sail section until Sail has run on it", () => {
    expect(applies("plan", { kind: "epic" })).toBe(false);
    expect(applies("review", { kind: "epic" })).toBe(false);
    expect(applies("sail", { kind: "epic" })).toBe(false);
    expect(applies("sail", { kind: "epic" }, true)).toBe(true);
  });

  it("shows Reviews wherever Sail reviewed a pull request, an epic's own too", () => {
    expect(applies("review", { kind: "epic" }, false, true)).toBe(true);
    expect(applies("review", { resolution: "completed" }, false, true)).toBe(true);
    expect(applies("review", { manual: true }, false, true)).toBe(true);
    // Those runs are listed there, so they are no reason for a Sail section.
    expect(applies("sail", { kind: "epic" }, false, true)).toBe(false);
  });

  it("keeps Reviews on a closed or manual task only for its past rounds", () => {
    const reviews = [{ findings: [] } as unknown as TaskReview];
    expect(applies("review", {})).toBe(true);
    expect(applies("review", { reviews })).toBe(true);
    expect(applies("review", { resolution: "completed" })).toBe(false);
    expect(applies("review", { resolution: "completed", reviews })).toBe(true);
    expect(applies("review", { manual: true })).toBe(false);
    expect(applies("review", { manual: true, reviews })).toBe(true);
  });

  it("shows Screenshots once there are some, else only on a ui task in Review", () => {
    expect(applies("screenshots", {})).toBe(false);
    expect(applies("screenshots", { phases: withScreenshots(1) })).toBe(true);
    expect(applies("screenshots", { labels: ["ui"], status: "review" })).toBe(true);
    expect(applies("screenshots", { labels: ["ui"], status: "in_progress" })).toBe(false);
    expect(applies("screenshots", { labels: ["backend"], status: "review" })).toBe(false);
    expect(applies("screenshots", { labels: ["ui"], status: "review", manual: true })).toBe(false);
    expect(applies("screenshots", { labels: ["ui"], status: "review", kind: "epic" })).toBe(false);
    expect(summarizeSection("screenshots", task({ phases: withScreenshots(3) }))).toBe("3");
    expect(summarizeSection("screenshots", task())).toBe("No screenshots attached");
  });

  it("shows a manual task's Sail section only once Sail has run on it", () => {
    expect(applies("sail", { manual: true })).toBe(false);
    expect(applies("sail", { manual: true }, true)).toBe(true);
    expect(applies("sail", {})).toBe(true);
  });
});

describe("navEntries", () => {
  const blocks = [
    { column: "main", sections: ["description"] },
    { column: "rail", sections: ["sessions", "links"] },
    { column: "main", sections: ["plan"] },
    { column: "rail", sections: ["sail"] },
  ] as const;

  it("lists Top, then the sections in the page's order", () => {
    const entries = navEntries(task(), blocks, false, NO_RUNS);
    expect(entries.map((e) => e.id)).toEqual(["top", "description", "sessions", "links", "plan", "sail"]);
    expect(new Set(entries.map((e) => e.column))).toEqual(new Set(["main"]));
  });

  it("lists the main column before the side column, and says which one each scrolls", () => {
    expect(navEntries(task(), blocks, true, NO_RUNS).map((e) => [e.id, e.column])).toEqual([
      ["top", "main"],
      ["description", "main"],
      ["plan", "main"],
      ["sessions", "rail"],
      ["links", "rail"],
      ["sail", "rail"],
    ]);
  });

  it("marks what needs a look and what is empty", () => {
    const failed = { kind: "session_failed", severity: "error", message: "It failed" } as AttentionReason;
    const entries = navEntries(
      task({ description: "What", links: [session], attention: [failed] }),
      blocks,
      false,
      NO_RUNS,
    );
    const entry = (id: string) => entries.find((e) => e.id === id)!;
    expect(entry("sessions")).toMatchObject({ attention: failed, empty: false });
    expect(entry("description")).toMatchObject({ attention: null, empty: false });
    expect(entry("plan").empty).toBe(true);
    expect(entry("links").empty).toBe(true);
    expect(entry("sail").empty).toBe(false);
    expect(entry("top").empty).toBe(false);
  });
});

describe("the side nav's marked entry", () => {
  const start = { main: "top", rail: "review", column: "main" } as const;

  it("follows the column last scrolled, not one whose content changed size", () => {
    expect(currentNavId(movePosition(start, "rail", "links", false), true)).toBe("top");
    const inRail = movePosition(start, "rail", "links", true);
    expect(currentNavId(inRail, true)).toBe("links");
    expect(currentNavId(movePosition(inRail, "main", "plan", true), true)).toBe("plan");
  });

  it("is the main column's when there is only one", () => {
    const inRail = movePosition(start, "rail", "links", true);
    expect(currentNavId(inRail, false)).toBe("top");
    expect(currentNavId(movePosition(inRail, "rail", null, false), true)).toBe("top");
  });

  it("keeps the same object when nothing moved, so a scroll frame doesn't re-render", () => {
    expect(movePosition(start, "main", "top", true)).toBe(start);
  });
});

describe("firstLine", () => {
  it("strips leading markdown syntax and skips blank lines", () => {
    expect(firstLine("\n\n## **Goal**: ship it\nmore")).toBe("Goal: ship it");
    expect(firstLine("- [x] done thing")).toBe("done thing");
    expect(firstLine("> quoted `code`")).toBe("quoted code");
    expect(firstLine("> [!WARNING]\n> Back up first.")).toBe("Back up first.");
    expect(firstLine("  \n ")).toBeNull();
    expect(firstLine(null)).toBeNull();
  });
});

describe("sectionAttention", () => {
  const reason = (kind: AttentionReason["kind"], severity: AttentionReason["severity"] = "warning") => ({
    kind,
    severity,
    message: `${kind} message`,
    key: kind,
    fingerprint: "",
  });
  const EXPECTED = {
    sail: ["sail"],
    sessions: ["session_needs_input", "session_failed"],
    plan: ["blocked_step"],
    review: ["review_stalled", "review_stuck", "review_failed", "review_unattended"],
  } as const;

  it("maps each kind to its section", () => {
    expect(SECTION_ATTENTION).toEqual(EXPECTED);
    for (const [id, kinds] of Object.entries(EXPECTED)) {
      for (const kind of kinds) {
        const shown = sectionAttention(id as keyof typeof EXPECTED, task({ attention: [reason(kind)] }), NO_RUNS);
        expect(shown?.kind).toBe(kind);
      }
    }
  });

  it("leaves import_failed, agent_request and a pull request's to their own places", () => {
    const attention = [
      reason("import_failed", "error"),
      reason("agent_request"),
      ...PR_ATTENTION.map((k) => reason(k)),
    ];
    for (const id of SECTION_IDS) expect(sectionAttention(id, task({ attention }), NO_RUNS)).toBeNull();
  });

  it("puts Sail's flag with the run behind it", () => {
    const flagged = task({ attention: [reason("sail")] });
    expect(sectionAttention("review", flagged, NO_RUNS)).toBeNull();
    expect(sectionAttention("review", flagged, { reviewFlagged: true })?.kind).toBe("sail");
    expect(sectionAttention("sail", flagged, { reviewFlagged: true })).toBeNull();
  });

  it("ignores reasons that belong to another section", () => {
    const attention = [reason("blocked_step", "error")];
    expect(sectionAttention("sessions", task({ attention }), NO_RUNS)).toBeNull();
    expect(sectionAttention("plan", task({ attention }), NO_RUNS)?.kind).toBe("blocked_step");
  });

  it("picks an error before a warning, else the first", () => {
    const warning = reason("session_needs_input");
    const error = reason("session_failed", "error");
    expect(sectionAttention("sessions", task({ attention: [warning, error] }), NO_RUNS)).toEqual(error);
    expect(sectionAttention("sessions", task({ attention: [warning, reason("session_failed")] }), NO_RUNS)).toEqual(
      warning,
    );
  });
});

describe("summarizeSection", () => {
  it("properties", () => {
    expect(summarizeSection("properties", task())).toBe("No model suggested");
    const set = { suggestedModel: { tier: "deep", reason: null }, priority: true } as const;
    expect(summarizeSection("properties", task(set))).toBe("Deep model · priority");
    expect(summarizeSection("properties", task({ manual: true }))).toBe("No model suggested · for a person");
  });

  it("sessions, with a thread problem", () => {
    expect(summarizeSection("sessions", task({ links: [link] }))).toBe("None");
    expect(summarizeSection("sessions", task({ links: [thread, session, link] }))).toBe("2");
    const attention = [
      { kind: "pr_checks_failing", severity: "error", message: "PR #4 checks failing" },
      { kind: "session_needs_input", severity: "warning", message: "Needs input" },
    ] as SectionTask["attention"];
    expect(summarizeSection("sessions", task({ links: [thread, link], attention }))).toBe("1 · Needs input");
  });

  it("links, without the sessions and pull requests, which are elsewhere", () => {
    const pr = { id: "p", kind: "pr" } as TaskLink;
    expect(summarizeSection("links", task({ links: [thread, session, pr] }))).toBe("None");
    expect(summarizeSection("links", task({ links: [thread, pr, link] }))).toBe("1");
    const mockup = { ...link, kind: "url", label: "Mockup" } as typeof link;
    expect(summarizeSection("links", task({ links: [link, mockup] }))).toBe("2 · mockup");
  });

  it("relations, naming only the blockers still open", () => {
    expect(summarizeSection("relations", task())).toBe("None");
    expect(summarizeSection("relations", task({ blockedBy: [relation(4, "planned"), relation(5, "done")] }))).toBe(
      "blocked by #4",
    );
    expect(summarizeSection("relations", task({ blockedBy: [relation(5, "done")] }))).toBe("Unblocked");
    expect(
      summarizeSection("relations", task({ blockedBy: [relation(4, "review")], blocks: [relation(8, "backlog")] })),
    ).toBe("blocked by #4 · blocks #8");
  });

  it("sail says first that the task needs approval", () => {
    const origin = { kind: "client", id: "d1", name: "laptop", cameFrom: null } as const;
    const gate = { origin, approval: null, needed: true, version: "v1" };
    expect(summarizeSection("sail", task({ sail: true, gate }))).toBe("Needs approval · May start");
    expect(summarizeSection("sail", task({ sail: true, gate: { ...gate, needed: false, version: null } }))).toBe(
      "May start",
    );
  });

  it("sail says what it may do with the task", () => {
    expect(summarizeSection("sail", task())).toBe("Not automated");
    expect(summarizeSection("sail", task({ sail: true, autoMerge: false, priority: true }))).toBe("May start");
    expect(summarizeSection("sail", task({ sail: true, autoReview: true, autoMerge: true }))).toBe(
      "May start · Never checks with you",
    );
    expect(summarizeSection("sail", task({ autoMerge: true }))).toBe("Never checks with you");
    expect(summarizeSection("sail", task({ mockupFirst: true }))).toBe("Not automated · Mockup first");
    // Into its epic's branch it goes without asking anyway.
    expect(summarizeSection("sail", task({ sail: true, autoMerge: true, integrationBranch: "epic/9-x" }))).toBe(
      "May start",
    );
    // An explicit Off reads like Default: nothing is on. Auto-review and the reviewer are for Reviews to say.
    expect(summarizeSection("sail", task({ sail: false, autoReview: false }))).toBe("Not automated");
    expect(summarizeSection("sail", task({ autoReview: true, reviewModel: { tier: "deep" } }), NOW, true)).toBe(
      "Not automated",
    );
    expect(
      summarizeSection(
        "sail",
        task({
          sail: true,
          operationModels: { taskRun: { model: { tier: "deep" } }, prFix: { model: { tier: "light" } } },
        }),
      ),
    ).toBe("May start · 2 models set");
    expect(summarizeSection("sail", task({ manual: true, autoReview: true }))).toBe("Runs on this task");
  });

  it("review", () => {
    expect(summarizeSection("review", task())).toBe("Not reviewed yet · Auto-review off");
    // A task that sets nothing follows the board's Auto-review.
    expect(summarizeSection("review", task(), NOW, true)).toBe("Not reviewed yet · Auto-review on");
    expect(summarizeSection("review", task({ autoReview: false, reviewModel: { tier: "deep" } }), NOW, true)).toBe(
      "Not reviewed yet · Auto-review off · Reviewer deep",
    );
    // The runs may hold a review: it isn't "Not reviewed yet" until they have loaded.
    expect(summarizeSection("review", task(), NOW, true, { ...NO_RUNS, unknown: true })).toBe("Auto-review on");
    // Closed and manual tasks get no new rounds, so there's nothing to set.
    expect(summarizeSection("review", task({ manual: true, reviewModel: { tier: "deep" } }))).toBe("Not reviewed yet");
    expect(summarizeSection("review", task({ resolution: "wont_do" }))).toBe("Not reviewed yet");
    expect(summarizeSection("review", task({ review: summary("running"), reviews: [round(["open"])] }))).toBe(
      "Reviewing",
    );
    const reviews = [round(["open", "fixed"]), round(["open"])];
    expect(summarizeSection("review", task({ review: summary("changes_requested"), reviews }))).toBe("2 open findings");
    expect(summarizeSection("review", task({ review: summary("clean"), reviews: [round(["fixed"])] }))).toBe(
      "Reviewed",
    );
  });

  it("plan", () => {
    expect(summarizeSection("plan", task())).toBe("No plan yet");
    expect(summarizeSection("plan", task({ progress: { done: 3, total: 3 } }))).toBe("3/3");
    const currentStep = { id: "s", title: "Wire it up", phaseTitle: "P", status: "todo", index: "2.1" } as const;
    expect(summarizeSection("plan", task({ progress: { done: 4, total: 10 }, currentStep }))).toBe(
      "4/10 · 2.1 Wire it up",
    );
  });

  it("description falls back from description to plan context", () => {
    expect(summarizeSection("description", task())).toBe("Empty");
    expect(summarizeSection("description", task({ planContext: "# Context" }))).toBe("Context");
    expect(summarizeSection("description", task({ description: "What", planContext: "Why" }))).toBe("What");
  });

  it("logbook", () => {
    expect(summarizeSection("logbook", task(), NOW)).toBe("No entries yet");
    const events = [{ at: "2026-10-15T08:00:00Z" }, { at: "2026-10-15T10:00:00Z" }] as SectionTask["events"];
    expect(summarizeSection("logbook", task({ events }), NOW)).toBe("2 · last 2h ago");
    expect(
      summarizeSection("logbook", task({ events: [{ at: "2026-10-15T12:00:00Z" }] as SectionTask["events"] }), NOW),
    ).toBe("1 · last just now");
  });
});
