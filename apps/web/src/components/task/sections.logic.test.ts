import {
  attachmentToken,
  type AttentionReason,
  type TaskLink,
  type TaskRelation,
  type TaskReview,
  type TaskReviewSummary,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import type { PlainLink } from "./links.logic";
import {
  collapsedByDefault,
  currentNavId,
  firstLine,
  limitItems,
  linkSummaryChips,
  movePosition,
  moveSection,
  moveSectionToColumn,
  navEntries,
  normalizeSectionLayout,
  relationChipGroups,
  SECTION_ATTENTION,
  SECTION_IDS,
  sectionApplies,
  type SectionId,
  sectionAttention,
  sectionColumn,
  sectionsInColumn,
  splitsIntoColumns,
  summarizeSection,
  type SectionTask,
  withCollapseChoice,
} from "./sections.logic";

const NOW = Date.parse("2026-10-15T12:00:00Z");

function task(patch: Partial<SectionTask> = {}): SectionTask {
  return {
    kind: "task",
    labels: [],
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

describe("normalizeSectionLayout", () => {
  it("defaults everything when nothing is stored", () => {
    expect(normalizeSectionLayout({})).toEqual({ order: [...SECTION_IDS], hidden: [], collapsed: {}, columns: {} });
  });

  it("drops unknown and duplicate ids and appends missing sections", () => {
    const layout = normalizeSectionLayout({ order: ["plan", "nope", "plan", 3, "logbook"] });
    expect(layout.order).toEqual([
      "plan",
      "logbook",
      "labels",
      "screenshots",
      "sessions",
      "usage",
      "links",
      "review",
      "sail",
      "details",
      "relations",
    ]);
  });

  it("places Sessions and Usage before Links in a saved order that lacks them, but not in the default", () => {
    expect(normalizeSectionLayout({ order: ["labels", "links", "plan"] }).order.slice(0, 5)).toEqual([
      "labels",
      "screenshots",
      "sessions",
      "usage",
      "links",
    ]);
    expect(normalizeSectionLayout({}).order.slice(0, 4)).toEqual(["labels", "screenshots", "sessions", "links"]);
  });

  it("keeps known hidden ids in default order and only boolean collapsed choices", () => {
    const layout = normalizeSectionLayout({
      hidden: ["review", "bogus", "labels", "review"],
      collapsed: { plan: true, links: false, bogus: true, logbook: "yes" },
    });
    expect(layout.hidden).toEqual(["labels", "review"]);
    expect(layout.collapsed).toEqual({ plan: true, links: false });
  });

  it("places Sessions before Links in a layout saved without it, keeping the user's order", () => {
    const saved = ["plan", "labels", "links", "relations", "review", "sail", "details", "logbook"];
    expect(normalizeSectionLayout({ order: saved }).order).toEqual([
      "plan",
      "labels",
      "screenshots",
      "sessions",
      "usage",
      "links",
      "relations",
      "review",
      "sail",
      "details",
      "logbook",
    ]);
  });

  it("keeps Sessions where the user put it once it is saved", () => {
    const order = [
      "sessions",
      "plan",
      "labels",
      "usage",
      "links",
      "relations",
      "review",
      "sail",
      "details",
      "logbook",
      "screenshots",
    ];
    expect(normalizeSectionLayout({ order }).order).toEqual(order);
  });

  it("places Usage before Links in a layout saved without it", () => {
    const saved = ["sessions", "plan", "labels", "links", "relations", "review", "sail", "details", "logbook"];
    expect(normalizeSectionLayout({ order: saved }).order.slice(0, 6)).toEqual([
      "sessions",
      "plan",
      "labels",
      "screenshots",
      "usage",
      "links",
    ]);
  });

  it("places Screenshots after Labels in a layout saved without it, wherever the user has Labels", () => {
    const saved = ["plan", "details", "labels", "sessions", "usage", "links", "review", "sail", "relations", "logbook"];
    const layout = normalizeSectionLayout({ order: saved, hidden: ["labels"], collapsed: { labels: true } });
    expect(layout.order.slice(0, 5)).toEqual(["plan", "details", "labels", "screenshots", "sessions"]);
    expect(layout.hidden).toEqual(["labels"]);
    expect(layout.collapsed).toEqual({ labels: true });
  });

  it("drops the Automation section a saved layout still names: it is part of Sail now", () => {
    const saved = ["automation", "review", "plan", "sessions", "labels", "links", "relations", "sail", "details"];
    const layout = normalizeSectionLayout({ order: saved, hidden: ["automation"], collapsed: { automation: true } });
    expect(layout.order).toEqual([
      "review",
      "plan",
      "sessions",
      "labels",
      "screenshots",
      "usage",
      "links",
      "relations",
      "sail",
      "details",
      "logbook",
    ]);
    expect(layout.hidden).toEqual([]);
    expect(layout.collapsed).toEqual({});
  });

  it("hides Sessions with Links in a layout saved before Sessions existed", () => {
    const order = ["labels", "links", "relations", "review", "sail", "plan", "details", "logbook"];
    expect(normalizeSectionLayout({ order, hidden: ["links", "review"] }).hidden).toEqual([
      "sessions",
      "links",
      "review",
    ]);
    // Once saved with Sessions, showing it again sticks.
    expect(normalizeSectionLayout({ order: ["sessions", ...order], hidden: ["links"] }).hidden).toEqual(["links"]);
  });

  it("collapses Sessions with Links in a layout saved before Sessions existed", () => {
    const order = ["labels", "links", "relations", "review", "sail", "plan", "details", "logbook"];
    expect(normalizeSectionLayout({ order, collapsed: { links: true } }).collapsed).toEqual({
      links: true,
      sessions: true,
    });
    expect(normalizeSectionLayout({ order, collapsed: { links: false } }).collapsed.sessions).toBe(false);
    expect(normalizeSectionLayout({ order, collapsed: { plan: true } }).collapsed).toEqual({ plan: true });
    // Once saved with Sessions, its own choice stays.
    expect(normalizeSectionLayout({ order: ["sessions", ...order], collapsed: { links: true } }).collapsed).toEqual({
      links: true,
    });
  });

  it("survives garbage", () => {
    expect(normalizeSectionLayout({ order: "plan", hidden: null, collapsed: 5 })).toEqual(normalizeSectionLayout({}));
  });
});

describe("moveSection", () => {
  it("moves a section to the target's slot in either direction", () => {
    expect(moveSection(["labels", "links", "plan"], "plan", "labels")).toEqual(["plan", "labels", "links"]);
    expect(moveSection(["labels", "links", "plan"], "labels", "plan")).toEqual(["links", "plan", "labels"]);
  });
});

describe("collapsedByDefault", () => {
  it("collapses empty sections and always the Logbook", () => {
    const empty = task();
    expect(SECTION_IDS.filter((id) => collapsedByDefault(id, empty))).toEqual([
      "screenshots",
      "sessions",
      "links",
      "review",
      "details",
      "usage",
      "relations",
      "logbook",
    ]);
  });

  it("opens sections with content", () => {
    const full = task({
      links: [link],
      blocks: [relation(2, "planned")],
      reviews: [round([])],
      planContext: "Why",
      phases: withScreenshots(1),
    });
    expect(SECTION_IDS.filter((id) => collapsedByDefault(id, full))).toEqual(["sessions", "usage", "logbook"]);
  });

  it("opens Sessions and Links by their own kind of link", () => {
    expect(collapsedByDefault("sessions", task({ links: [thread] }))).toBe(false);
    expect(collapsedByDefault("links", task({ links: [thread, session] }))).toBe(true);
    expect(collapsedByDefault("sessions", task({ links: [link] }))).toBe(true);
    expect(collapsedByDefault("links", task({ links: [session, link] }))).toBe(false);
  });

  it("opens an epic's Sail only when a run needs attention: it has runs and no settings", () => {
    const flagged = task({
      kind: "epic",
      attention: [
        { kind: "sail", severity: "warning", message: "Merge epic PRs failed", key: "sail", fingerprint: "" },
      ],
    });
    expect(collapsedByDefault("sail", task({ kind: "epic" }))).toBe(true);
    expect(collapsedByDefault("sail", flagged)).toBe(false);
    expect(summarizeSection("sail", task({ kind: "epic" }))).toBe("Runs on this epic");
    expect(summarizeSection("sail", flagged)).toBe("Merge epic PRs failed");
  });

  it("treats whitespace-only text as empty", () => {
    expect(collapsedByDefault("details", task({ description: "  \n" }))).toBe(true);
  });
});

describe("withCollapseChoice", () => {
  it("saves a choice that differs from the default", () => {
    expect(withCollapseChoice({}, "links", false, true)).toEqual({ links: false });
    expect(withCollapseChoice({ plan: true }, "links", true, false)).toEqual({ plan: true, links: true });
  });

  it("clears the choice when it matches the default", () => {
    expect(withCollapseChoice({ links: false, plan: true }, "links", true, true)).toEqual({ plan: true });
  });
});

describe("sectionApplies", () => {
  const applies = (id: SectionId, patch: Partial<SectionTask>, hasSailRuns = false) =>
    sectionApplies(id, task(patch), { hasSailRuns });

  it("leaves out an epic's plan and review, and its Sail section until Sail has run on it", () => {
    expect(applies("plan", { kind: "epic" })).toBe(false);
    expect(applies("review", { kind: "epic" })).toBe(false);
    expect(applies("sail", { kind: "epic" })).toBe(false);
    expect(applies("sail", { kind: "epic" }, true)).toBe(true);
  });

  it("keeps Local review on a closed or manual task only for its past rounds", () => {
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
  const layout = normalizeSectionLayout({});
  const one = { exclude: [], twoColumns: false };
  const ids = (...args: Parameters<typeof navEntries>) => navEntries(...args).map((e) => e.id);

  it("lists Top, then the sections in the saved order", () => {
    expect(ids(task(), layout, one)).toEqual(["top", ...SECTION_IDS]);
    const moved = { ...layout, order: moveSection(layout.order, "logbook", "labels") };
    expect(ids(task(), moved, one).slice(0, 3)).toEqual(["top", "logbook", "labels"]);
  });

  it("leaves out hidden sections and ones that don't apply to the task", () => {
    const shown = ids(task(), { ...layout, hidden: ["usage"] }, { ...one, exclude: ["plan", "review"] });
    expect(shown).not.toContain("usage");
    expect(shown).not.toContain("plan");
    expect(shown).not.toContain("review");
    expect(shown).toContain("links");
  });

  it("lists the main column before the side column, and says which one each scrolls", () => {
    const entries = navEntries(task(), { ...layout, columns: { links: "main" } }, { exclude: [], twoColumns: true });
    expect(entries.map((e) => [e.id, e.column])).toEqual([
      ["top", "main"],
      ["screenshots", "main"],
      ["links", "main"],
      ["plan", "main"],
      ["details", "main"],
      ["logbook", "main"],
      ["labels", "rail"],
      ["sessions", "rail"],
      ["review", "rail"],
      ["sail", "rail"],
      ["usage", "rail"],
      ["relations", "rail"],
    ]);
    expect(new Set(navEntries(task(), layout, one).map((e) => e.column))).toEqual(new Set(["main"]));
  });

  it("marks what needs a look and what is empty", () => {
    const failing: AttentionReason = {
      kind: "pr_checks_failing",
      severity: "error",
      message: "Checks failing",
    } as AttentionReason;
    const entries = navEntries(task({ labels: ["ui"], attention: [failing] }), layout, one);
    const entry = (id: string) => entries.find((e) => e.id === id)!;
    expect(entry("links").attention).toEqual(failing);
    expect(entry("labels")).toMatchObject({ attention: null, empty: false });
    expect(entry("plan").empty).toBe(true);
    expect(entry("relations").empty).toBe(true);
    expect(entry("sail").empty).toBe(false);
    expect(entry("top").empty).toBe(false);
  });
});

describe("the side nav's marked entry", () => {
  const start = { main: "top", rail: "labels", column: "main" } as const;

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
    links: ["pr_checks_failing", "pr_changes_requested", "pr_conflict"],
    plan: ["blocked_step"],
    review: ["review_stalled", "review_stuck", "review_failed", "review_unattended"],
  } as const;

  it("maps each kind to its section", () => {
    expect(SECTION_ATTENTION).toEqual(EXPECTED);
    for (const [id, kinds] of Object.entries(EXPECTED)) {
      for (const kind of kinds) {
        const shown = sectionAttention(id as keyof typeof EXPECTED, task({ attention: [reason(kind)] }));
        expect(shown?.kind).toBe(kind);
      }
    }
  });

  it("leaves import_failed and agent_request to their own callouts", () => {
    const attention = [reason("import_failed", "error"), reason("agent_request")];
    for (const id of SECTION_IDS) expect(sectionAttention(id, task({ attention }))).toBeNull();
  });

  it("ignores reasons that belong to another section", () => {
    const attention = [reason("pr_conflict", "error")];
    expect(sectionAttention("sessions", task({ attention }))).toBeNull();
    expect(sectionAttention("links", task({ attention }))?.kind).toBe("pr_conflict");
  });

  it("picks an error before a warning, else the first", () => {
    const warning = reason("pr_changes_requested");
    const error = reason("pr_checks_failing", "error");
    expect(sectionAttention("links", task({ attention: [warning, error] }))).toEqual(error);
    expect(sectionAttention("links", task({ attention: [warning, reason("pr_conflict")] }))).toEqual(warning);
  });
});

describe("summarizeSection", () => {
  it("labels", () => {
    expect(summarizeSection("labels", task())).toBe("None");
    expect(summarizeSection("labels", task({ labels: ["bug", "ui"] }))).toBe("bug, ui");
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

  it("links, with the first link problem", () => {
    expect(summarizeSection("links", task())).toBe("None");
    expect(summarizeSection("links", task({ links: [thread] }))).toBe("None");
    expect(summarizeSection("links", task({ links: [link, link, thread] }))).toBe("2");
    const attention = [
      { kind: "blocked_step", severity: "warning", message: "Step blocked" },
      { kind: "pr_checks_failing", severity: "error", message: "PR #4 checks failing" },
    ] as SectionTask["attention"];
    expect(summarizeSection("links", task({ links: [link], attention }))).toBe("1 · PR #4 checks failing");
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
    expect(summarizeSection("sail", task({ sail: true, autoReview: true, autoMerge: true }))).toBe("May start, merge");
    // An explicit Off reads like Default: nothing is on. Auto-review and the reviewer are Local review's.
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
    // A task for a person has no settings here either, so it opens only when a run needs a look.
    expect(collapsedByDefault("sail", task({ manual: true }))).toBe(true);
  });

  it("review", () => {
    expect(summarizeSection("review", task())).toBe("Not reviewed yet · Auto-review off");
    // A task that sets nothing follows the board's Auto-review.
    expect(summarizeSection("review", task(), NOW, true)).toBe("Not reviewed yet · Auto-review on");
    expect(summarizeSection("review", task({ autoReview: false, reviewModel: { tier: "deep" } }), NOW, true)).toBe(
      "Not reviewed yet · Auto-review off · Reviewer deep",
    );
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

  it("details falls back from description to plan context", () => {
    expect(summarizeSection("details", task())).toBe("Empty");
    expect(summarizeSection("details", task({ planContext: "# Context" }))).toBe("Context");
    expect(summarizeSection("details", task({ description: "What", planContext: "Why" }))).toBe("What");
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

describe("limitItems", () => {
  it("keeps the first items and counts the rest", () => {
    expect(limitItems(["a", "b", "c", "d", "e"], 3)).toEqual({ shown: ["a", "b", "c"], hidden: 2 });
  });
});

describe("relationChipGroups", () => {
  it("colours blockers by whether they are done and lists open ones first", () => {
    const [group] = relationChipGroups({ blockedBy: [relation(1, "done"), relation(2, "in_progress")], blocks: [] });
    expect(group?.kind).toBe("blockedBy");
    expect(group?.chips.map((c) => [c.number, c.tone])).toEqual([
      [2, "blocking"],
      [1, "done"],
    ]);
  });

  it("lists what the task holds up as neutral, after the blockers", () => {
    const groups = relationChipGroups({ blockedBy: [relation(1, "planned")], blocks: [relation(9, "backlog")] });
    expect(groups.map((g) => g.kind)).toEqual(["blockedBy", "blocks"]);
    expect(groups[1]?.chips).toEqual([{ id: "t9", number: 9, title: "Task 9", tone: "neutral" }]);
  });
});

describe("linkSummaryChips", () => {
  const pr = (id: string) => ({ id, kind: "pr" }) as PlainLink;
  const jira = (id: string) => ({ id, kind: "ticket" }) as PlainLink;

  it("shows PRs and counts every other link as the rest", () => {
    expect(linkSummaryChips([pr("a"), jira("b"), jira("c")])).toEqual({ prs: [pr("a")], rest: 2 });
  });

  it("counts PRs past the cap as part of the rest", () => {
    const { prs, rest } = linkSummaryChips([pr("a"), pr("b"), pr("c"), pr("d"), jira("e")]);
    expect(prs.map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(rest).toBe(2);
  });
});

describe("section columns", () => {
  it("keeps the saved order within each column, and every section without one", () => {
    const order = ["logbook", "labels", "plan", "links", "details"] as const;
    expect(sectionsInColumn(order, "main")).toEqual(["logbook", "plan", "details"]);
    expect(sectionsInColumn(order, "rail")).toEqual(["labels", "links"]);
    expect(sectionsInColumn(order, undefined)).toEqual([...order]);
  });

  it("reorders within a column when a drop moves a section over one of its own column", () => {
    const order = normalizeSectionLayout({}).order;
    const moved = moveSection(order, "logbook", "plan");
    expect(sectionsInColumn(moved, "main")).toEqual(["screenshots", "logbook", "plan", "details"]);
    expect(sectionsInColumn(moved, "rail")).toEqual(sectionsInColumn(order, "rail"));
  });
});

describe("section columns", () => {
  it("keeps a moved section's column and drops unknown ids, values and choices that match the default", () => {
    const layout = normalizeSectionLayout({
      columns: { plan: "rail", usage: "main", labels: "rail", nope: "main", links: "side", details: 3 },
    });
    expect(layout.columns).toEqual({ plan: "rail", usage: "main" });
  });

  it("loads a layout saved before columns existed with every section in its default column", () => {
    expect(normalizeSectionLayout({ order: ["plan", "labels"] }).columns).toEqual({});
    expect(normalizeSectionLayout({ columns: "rail" }).columns).toEqual({});
  });

  it("reads the saved column, falling back to the default", () => {
    const columns = { plan: "rail", usage: "main" } as const;
    expect(sectionColumn(columns, "plan")).toBe("rail");
    expect(sectionColumn(columns, "details")).toBe("main");
    expect(sectionsInColumn(SECTION_IDS, "main", columns)).toEqual(["screenshots", "details", "usage", "logbook"]);
    expect(sectionsInColumn(SECTION_IDS, "rail", columns)).toEqual([
      "labels",
      "sessions",
      "links",
      "review",
      "sail",
      "plan",
      "relations",
    ]);
  });

  it("drops a section on a row of the other column at that row's place", () => {
    const layout = normalizeSectionLayout({});
    const moved = moveSectionToColumn(layout, "details", "rail", "links");
    expect(moved.columns).toEqual({ details: "rail" });
    expect(sectionsInColumn(moved.order, "rail", moved.columns)).toEqual([
      "labels",
      "sessions",
      "details",
      "links",
      "review",
      "sail",
      "usage",
      "relations",
    ]);
    expect(sectionsInColumn(moved.order, "main", moved.columns)).toEqual(["screenshots", "plan", "logbook"]);
  });

  it("puts a section moved without a drop target after the column's last section", () => {
    const layout = normalizeSectionLayout({});
    const moved = moveSectionToColumn(layout, "usage", "main");
    expect(moved.columns).toEqual({ usage: "main" });
    expect(sectionsInColumn(moved.order, "main", moved.columns)).toEqual([
      "screenshots",
      "plan",
      "details",
      "logbook",
      "usage",
    ]);
  });

  it("forgets the choice when a section goes back to its default column", () => {
    const layout = normalizeSectionLayout({ columns: { usage: "main" } });
    expect(moveSectionToColumn(layout, "usage", "rail").columns).toEqual({});
  });

  it("can empty a column and fill it again", () => {
    const layout = normalizeSectionLayout({});
    for (const id of ["screenshots", "plan", "details", "logbook"] as const) {
      Object.assign(layout, moveSectionToColumn(layout, id, "rail"));
    }
    expect(sectionsInColumn(layout.order, "main", layout.columns)).toEqual([]);
    const back = moveSectionToColumn(layout, "logbook", "main");
    expect(sectionsInColumn(back.order, "main", back.columns)).toEqual(["logbook"]);
    expect(back.order).toHaveLength(SECTION_IDS.length);
  });

  it("splits into two columns only while each has a shown section", () => {
    const layout = normalizeSectionLayout({});
    expect(splitsIntoColumns(layout)).toBe(true);
    const railHidden = { ...layout, hidden: sectionsInColumn(layout.order, "rail") };
    expect(splitsIntoColumns(railHidden)).toBe(false);
    const allInRail = normalizeSectionLayout({ columns: { plan: "rail", details: "rail", logbook: "rail" } });
    expect(splitsIntoColumns(allInRail)).toBe(true);
    // Screenshots alone stays in the main column: without any on this task there is nothing to split for.
    expect(splitsIntoColumns(allInRail, ["screenshots"])).toBe(false);
    // An epic leaves Plan out: Plan alone in the rail leaves nothing to show there.
    const planAlone = normalizeSectionLayout({
      columns: Object.fromEntries(sectionsInColumn(SECTION_IDS, "rail").map((id) => [id, "main"])),
    });
    const withPlan = { ...planAlone, columns: { ...planAlone.columns, plan: "rail" as const } };
    expect(splitsIntoColumns(withPlan)).toBe(true);
    expect(splitsIntoColumns(withPlan, ["plan", "review"])).toBe(false);
  });
});
