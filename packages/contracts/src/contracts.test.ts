import { describe, expect, it } from "vitest";
import {
  classifyLink,
  githubRepositoryOf,
  MachineName,
  machineNameFrom,
  deliveryHintApplies,
  formatProjectScope,
  parseProjectScope,
  epicBranchName,
  startedEpicTasks,
  codeBranch,
  lastMergeInto,
  deriveAttention,
  sessionHealth,
  isRunningSession,
  type AgentSessionStatus,
  type AttentionDismissal,
  type AttentionInput,
  type T3ThreadStatus,
  describeEpicRollup,
  deriveEpicStatus,
  awaitingBranchMerge,
  epicBranchMerge,
  type PrSnapshot,
  type TaskLink,
  deriveCurrentStep,
  deriveProgress,
  deriveProjectIdentity,
  dueState,
  DueDate,
  normalizeWorkspaceKey,
  parseImportSource,
  parsePlanMarkdown,
  planToMarkdown,
  PROJECT_ICON_IMAGE_MAX_LENGTH,
  ProjectIcon,
  T3ThreadSnapshot,
  TaskStatus,
  TaskStatusInput,
  TICKET_SYSTEM_PRESETS,
  type PlanPhase,
  StepStatus,
} from "./index.ts";

const jira = { ...TICKET_SYSTEM_PRESETS[0]!.system, linkTemplate: "https://jira.example.com/browse/{key}" };
const linear = TICKET_SYSTEM_PRESETS[1]!.system;

function phases(...defs: StepStatus[][]): PlanPhase[] {
  return defs.map((steps, pi) => ({
    id: `p${pi}`,
    title: `Phase ${pi + 1}`,
    position: String(pi),
    steps: steps.map((status, si) => ({
      id: `s${pi}.${si}`,
      phaseId: `p${pi}`,
      title: `Step ${pi + 1}.${si + 1}`,
      notes: null,
      status,
      position: String(si),
      startedAt: null,
      completedAt: null,
      updatedAt: "",
    })),
  }));
}

describe("deriveCurrentStep", () => {
  it("prefers the in-progress step", () => {
    expect(deriveCurrentStep(phases(["done", "todo"], ["in_progress"]))?.index).toBe("2.1");
  });
  it("falls back to blocked, then the first todo after the last completed step", () => {
    expect(deriveCurrentStep(phases(["done", "blocked", "todo"]))?.index).toBe("1.2");
    expect(deriveCurrentStep(phases(["todo", "done"], ["todo"]))?.index).toBe("2.1");
    expect(deriveCurrentStep(phases(["done", "skipped"], ["todo", "todo"]))?.id).toBe("s1.0");
  });
  it("returns null for an empty or fully complete plan", () => {
    expect(deriveCurrentStep([])).toBeNull();
    expect(deriveCurrentStep(phases(["done", "skipped"]))).toBeNull();
  });
});

describe("dueState", () => {
  it("compares calendar dates, across month and year edges", () => {
    expect(dueState("2026-11-01", "2026-11-02")).toBe("overdue");
    expect(dueState("2026-11-02", "2026-11-02")).toBe("today");
    expect(dueState("2026-11-03", "2026-11-02")).toBe("later");
    expect(dueState("2026-12-31", "2027-01-01")).toBe("overdue");
    expect(dueState("2027-01-01", "2026-12-31")).toBe("later");
    expect(dueState("2026-02-28", "2026-03-01")).toBe("overdue");
  });
});

describe("DueDate", () => {
  it("accepts real calendar dates only", () => {
    expect(DueDate.safeParse("2028-02-29").success).toBe(true);
    for (const bad of ["2026-02-30", "2026-13-01", "2026-1-1", "11/02/2026", "2026-11-02T00:00:00Z", ""]) {
      expect(DueDate.safeParse(bad).success).toBe(false);
    }
  });
});

describe("deriveProgress", () => {
  it("counts done and skipped as complete", () => {
    expect(deriveProgress(phases(["done", "skipped", "todo"], ["blocked"]))).toEqual({ done: 2, total: 4 });
  });
});

describe("deriveAttention", () => {
  const base = { id: "l", taskId: "t", label: null, syncedAt: null, createdAt: "" };
  const pr = (headOid: string | null, checks: "failing" | "passing" = "failing"): TaskLink => ({
    ...base,
    kind: "pr",
    url: "https://github.com/a/b/pull/1",
    ref: { host: "github.com", repo: "a/b", number: 1 },
    snapshot: {
      state: "open",
      title: "x",
      checks,
      reviewDecision: "changes_requested",
      mergeable: "conflicting",
      headRef: null,
      headOid,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  });
  const thread = (status: T3ThreadStatus, lastActivityAt = "2026-01-01T00:00:00.000Z"): TaskLink => ({
    ...base,
    kind: "t3_thread",
    url: "t3code://threads/e/t",
    ref: { environmentId: "e", threadId: "t" },
    snapshot: { title: "x", status, lastActivityAt },
  });
  const session = (status: AgentSessionStatus): TaskLink => ({
    ...base,
    kind: "agent_session",
    url: "agent-session://claude-code/x",
    ref: { harness: "claude-code", sessionId: "5f0c1b0e-0000-4000-8000-000000000000", cwd: "/repo" },
    snapshot: { status, inApp: false },
  });
  /** Dismisses everything `input` raises, as the user would, and returns the dismissals. */
  const dismissAll = (input: AttentionInput): AttentionDismissal[] =>
    deriveAttention(input).attention.map(({ key, fingerprint }) => ({
      key,
      fingerprint,
      actor: "user",
      dismissedAt: "2026-01-02T00:00:00.000Z",
    }));
  const kinds = (input: AttentionInput) => deriveAttention(input).attention.map((r) => r.kind);

  it("warns about a failed import, with the reason", () => {
    const failed = { status: "failed", error: "gh isn't signed in", sourceUrl: "PROJ-1" } as const;
    expect(deriveAttention({ phases: [], links: [], issueImport: failed }).attention).toMatchObject([
      { kind: "import_failed", severity: "warning", message: "Import failed: gh isn't signed in", key: "import" },
    ]);
    expect(kinds({ phases: [], links: [], issueImport: { ...failed, status: "pending", error: null } })).toEqual([]);
  });

  it("flags blocked steps and failing PRs", () => {
    expect(kinds({ phases: phases(["blocked"]), links: [pr("abc")] })).toEqual([
      "blocked_step",
      "pr_checks_failing",
      "pr_changes_requested",
      "pr_conflict",
    ]);
  });

  it("flags a session that waits or failed, whatever runs it, named for its provider", () => {
    expect(deriveAttention({ phases: [], links: [thread("failed")] }).attention).toMatchObject([
      { kind: "session_failed", severity: "error", message: "Thread failed", key: "link:l" },
    ]);
    expect(deriveAttention({ phases: [], links: [thread("approval")] }).attention).toMatchObject([
      { kind: "session_needs_input", message: "Thread awaiting approval" },
    ]);
    expect(kinds({ phases: [], links: [thread("working"), thread("done"), session("idle")] })).toEqual([]);
  });

  it("flags an agent session waiting on the user, and tells one wait from the next by when it began", () => {
    expect(deriveAttention({ phases: [], links: [session("input")] }).attention).toMatchObject([
      { kind: "session_needs_input", message: "Session awaiting input" },
    ]);
    expect(sessionHealth(session("approval"))).toMatchObject({ state: "waiting", waitingFor: "approval" });
    const asked = { ...session("input"), snapshot: { status: "input", inApp: false, lastActivityAt: "2026-01-03" } };
    expect(sessionHealth(asked as TaskLink)?.activityAt).toBe("2026-01-03");
    expect(isRunningSession("input")).toBe(true);
  });

  it("leaves a Sail run's failed session to the sail flag", () => {
    expect(sessionHealth(session("failed"))).toMatchObject({ state: "failed", sailRun: true });
    expect(kinds({ phases: [], links: [session("failed")], sail: "Review failed" })).toEqual(["sail"]);
  });

  it("drops a failed session once the task is Done, but not one waiting on the user", () => {
    expect(kinds({ phases: [], links: [thread("failed")], status: "review" })).toEqual(["session_failed"]);
    expect(kinds({ phases: [], links: [thread("failed")], status: "done" })).toEqual([]);
    expect(kinds({ phases: [], links: [thread("input")], status: "done" })).toEqual(["session_needs_input"]);
  });

  it("hides a dismissed reason while the state that raised it stands", () => {
    const input = { phases: phases(["blocked"]), links: [thread("failed"), pr("abc")] };
    const dismissals = dismissAll(input);
    const result = deriveAttention({ ...input, dismissals });
    expect(result.attention).toEqual([]);
    expect(result.dismissed.map((r) => r.kind)).toEqual([
      "blocked_step",
      "session_failed",
      "pr_checks_failing",
      "pr_changes_requested",
      "pr_conflict",
    ]);
    expect(result.dismissed[0]).toMatchObject({ dismissedBy: "user", dismissedAt: "2026-01-02T00:00:00.000Z" });
  });

  it("raises a dismissed session again when it runs and fails again", () => {
    const dismissals = dismissAll({ phases: [], links: [thread("failed")] });
    const again = { phases: [], links: [thread("failed", "2026-01-03T00:00:00.000Z")], dismissals };
    expect(kinds(again)).toEqual(["session_failed"]);
    expect(deriveAttention(again).dismissed).toEqual([]);
    // The same thread now waiting on the user is a different state too.
    expect(kinds({ phases: [], links: [thread("input")], dismissals })).toEqual(["session_needs_input"]);
  });

  it("raises dismissed PR flags again on a new head commit", () => {
    const dismissals = dismissAll({ phases: [], links: [pr("abc")] });
    expect(kinds({ phases: [], links: [pr("abc")], dismissals })).toEqual([]);
    expect(kinds({ phases: [], links: [pr("def")], dismissals })).toEqual([
      "pr_checks_failing",
      "pr_changes_requested",
      "pr_conflict",
    ]);
    // A host that reports no head commit falls back to when the PR last changed.
    const noHead = dismissAll({ phases: [], links: [pr(null)] });
    expect(kinds({ phases: [], links: [pr(null)], dismissals: noHead })).toEqual([]);
  });

  it("raises dismissed blocked steps again when another step is blocked", () => {
    const one = phases(["blocked", "todo"]);
    const dismissals = dismissAll({ phases: one, links: [] });
    expect(kinds({ phases: one, links: [], dismissals })).toEqual([]);
    const two = [{ ...one[0]!, steps: one[0]!.steps.map((s) => ({ ...s, status: "blocked" as const })) }];
    expect(kinds({ phases: two, links: [], dismissals })).toEqual(["blocked_step"]);
  });
});

describe("T3ThreadSnapshot", () => {
  it("parses snapshots stored before the detail fields existed", () => {
    expect(T3ThreadSnapshot.parse({ title: "x", status: "done" })).toEqual({ title: "x", status: "done" });
  });
});

describe("normalizeWorkspaceKey", () => {
  it("normalizes Windows paths case-insensitively", () => {
    expect(normalizeWorkspaceKey("C:\\Code\\T3Code\\")).toBe("c:/code/t3code");
    expect(normalizeWorkspaceKey("c:/code/t3code")).toBe("c:/code/t3code");
  });
  it("keeps POSIX case and strips trailing slashes", () => {
    expect(normalizeWorkspaceKey("/home/Me/proj//")).toBe("/home/Me/proj");
    expect(normalizeWorkspaceKey("/")).toBe("/");
  });
});

describe("deriveProjectIdentity", () => {
  it("builds monograms like T3 Code", () => {
    expect(deriveProjectIdentity("t3code").monogram).toBe("T3");
    expect(deriveProjectIdentity("shop tools").monogram).toBe("ST");
    expect(deriveProjectIdentity("storefront").monogram).toBe("ST");
    expect(deriveProjectIdentity("").monogram).toBe("PR");
  });
});

describe("ProjectIcon image", () => {
  const ok = (dataUrl: string) => ProjectIcon.safeParse({ kind: "image", dataUrl }).success;

  it("accepts raster base64 data URLs", () => {
    for (const type of ["png", "jpeg", "webp", "gif"]) expect(ok(`data:image/${type};base64,iVBORw0KGgo=`)).toBe(true);
  });

  it("rejects SVG, remote URLs, non-base64 payloads and oversized values", () => {
    expect(ok("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);
    expect(ok("https://example.com/icon.png")).toBe(false);
    expect(ok("data:image/png,<svg onload=alert(1)>")).toBe(false);
    expect(ok(`data:image/png;base64,${"A".repeat(PROJECT_ICON_IMAGE_MAX_LENGTH)}`)).toBe(false);
  });
});

describe("classifyLink", () => {
  it("recognizes PRs, tickets and T3 threads", () => {
    expect(classifyLink("https://github.com/acme/app/pull/42")).toMatchObject({
      kind: "pr",
      ref: { host: "github.com", repo: "acme/app", number: 42 },
    });
    expect(classifyLink("https://dev.azure.com/org/proj/_git/repo/pullrequest/7")).toMatchObject({
      kind: "pr",
      ref: null,
    });
    expect(classifyLink("ABC-123", { ticketSystems: [jira] })).toEqual({
      kind: "ticket",
      ref: { system: "jira", key: "ABC-123" },
      url: "ABC-123",
    });
    expect(classifyLink("t3code://threads/env-1/thread%3A2")).toMatchObject({
      kind: "t3_thread",
      ref: { environmentId: "env-1", threadId: "thread:2" },
    });
    expect(classifyLink("https://example.com")).toEqual({ kind: "url", url: "https://example.com" });
    expect(classifyLink("not a link")).toBeNull();
  });

  describe("with a detected T3", () => {
    const t3 = { environmentId: "env-1", origin: "http://127.0.0.1:3773" };
    const uuid = "bca46358-2812-4417-93f7-e151c0f96292";

    it("turns a bare thread id into a thread link in the detected environment", () => {
      expect(classifyLink(uuid, { t3 })).toEqual({
        kind: "t3_thread",
        url: `t3code://threads/env-1/${uuid}`,
        ref: { environmentId: "env-1", threadId: uuid },
      });
      expect(classifyLink(` ${uuid.toUpperCase()} `, { t3 })).toMatchObject({
        kind: "t3_thread",
        ref: { threadId: uuid },
      });
      expect(classifyLink("thread:project:p1:t1", { t3 })).toMatchObject({
        kind: "t3_thread",
        ref: { environmentId: "env-1", threadId: "thread:project:p1:t1" },
      });
    });

    it("leaves a bare id unrecognised without a detected T3, or with a half-detected one", () => {
      expect(classifyLink(uuid)).toBeNull();
      expect(classifyLink(uuid, { t3: null })).toBeNull();
      expect(classifyLink(uuid, { t3: { environmentId: null, origin: null } })).toBeNull();
    });

    it("does not take other text for a thread id", () => {
      expect(classifyLink("thread:", { t3 })).toBeNull();
      expect(classifyLink(`${uuid} extra`, { t3 })).toBeNull();
      expect(classifyLink("bca46358", { t3 })).toBeNull();
    });

    it("recognises browser URLs of the detected T3 only", () => {
      expect(classifyLink(`http://127.0.0.1:3773/env-1/${uuid}`, { t3 })).toMatchObject({
        kind: "t3_thread",
        ref: { environmentId: "env-1", threadId: uuid },
      });
      expect(classifyLink(`http://127.0.0.1:3773/env-1/${uuid}/?x=1#y`, { t3 })).toMatchObject({ kind: "t3_thread" });
      // Another origin, another environment, or a different page of the T3 app stays a plain URL.
      for (const url of [
        `http://127.0.0.1:9999/env-1/${uuid}`,
        `http://127.0.0.1:3773/env-2/${uuid}`,
        "http://127.0.0.1:3773/settings",
        `http://127.0.0.1:3773/env-1/${uuid}/diff`,
      ]) {
        expect(classifyLink(url, { t3 })).toEqual({ kind: "url", url });
      }
    });
  });

  it("treats /owner/repo/pull/n on any host as a GitHub-style PR", () => {
    expect(classifyLink("https://github.com/acme/app/pull/42/files?w=1")).toMatchObject({
      kind: "pr",
      ref: { host: "github.com", repo: "acme/app", number: 42 },
    });
    expect(classifyLink("https://GHE.Example.com/team/svc/pull/7")).toMatchObject({
      kind: "pr",
      ref: { host: "ghe.example.com", repo: "team/svc", number: 7 },
    });
    expect(classifyLink("https://example.ghe.com/team/svc/pull/8#discussion")).toMatchObject({
      kind: "pr",
      ref: { host: "example.ghe.com", repo: "team/svc", number: 8 },
    });
    expect(classifyLink("https://bitbucket.org/team/repo/pull-requests/3")).toMatchObject({ kind: "pr", ref: null });
    expect(classifyLink("https://org.visualstudio.com/proj/_git/repo/pullrequest/9")).toMatchObject({
      kind: "pr",
      ref: null,
    });
    expect(classifyLink("https://github.com/acme/app/pull/42abc")).toMatchObject({ kind: "url" });
    expect(classifyLink("https://github.com/acme/app/issues/42")).toMatchObject({
      kind: "issue",
      ref: { host: "github.com", repo: "acme/app", number: 42 },
    });
    expect(classifyLink("https://github.com/acme/pull/42")).toMatchObject({ kind: "url" });
  });
});

describe("parseImportSource", () => {
  const { linkTemplate: _template, ...unlinked } = jira;
  const ticketSystems = [unlinked];

  it("reads a configured system's bare key and URL", () => {
    expect(parseImportSource("PROJ-123", ticketSystems)).toEqual({
      kind: "ticket",
      ref: { system: "jira", key: "PROJ-123" },
      url: "PROJ-123",
      placeholder: "PROJ-123",
    });
    expect(parseImportSource("  PROJ-123 ", [jira])).toMatchObject({
      kind: "ticket",
      url: "PROJ-123",
    });
    expect(parseImportSource("https://jira.example.com/browse/ABC-7?focusedId=1", ticketSystems)).toEqual({
      kind: "ticket",
      ref: { system: "jira", key: "ABC-7" },
      url: "https://jira.example.com/browse/ABC-7?focusedId=1",
      placeholder: "ABC-7",
    });
  });

  it("reads a GitHub issue URL on any host", () => {
    expect(parseImportSource("https://github.com/acme/app/issues/45")).toEqual({
      kind: "issue",
      ref: { host: "github.com", repo: "acme/app", number: 45 },
      url: "https://github.com/acme/app/issues/45",
      placeholder: "acme/app#45",
    });
    expect(parseImportSource("https://ghe.example.com/team/svc/issues/8#issuecomment-1")).toMatchObject({
      kind: "issue",
      ref: { host: "ghe.example.com", repo: "team/svc", number: 8 },
    });
  });

  it("reads a GitHub milestone URL on any host, and leaves it a plain url link", () => {
    expect(parseImportSource("https://github.com/acme/app/milestone/7")).toEqual({
      kind: "milestone",
      ref: { host: "github.com", repo: "acme/app", number: 7 },
      url: "https://github.com/acme/app/milestone/7",
      placeholder: "acme/app milestone 7",
    });
    expect(parseImportSource("https://GHE.example.com/team/svc/milestone/12?closed=1")).toMatchObject({
      kind: "milestone",
      ref: { host: "ghe.example.com", repo: "team/svc", number: 12 },
      url: "https://GHE.example.com/team/svc/milestone/12?closed=1",
    });
    expect(classifyLink("https://github.com/acme/app/milestone/7")).toEqual({
      kind: "url",
      url: "https://github.com/acme/app/milestone/7",
    });
  });

  it("is null for anything else", () => {
    expect(parseImportSource("https://github.com/acme/app/milestones", ticketSystems)).toBeNull();
    expect(parseImportSource("https://github.com/acme/app/milestone/new", ticketSystems)).toBeNull();
    expect(parseImportSource("https://github.com/acme/app/milestone/7x", ticketSystems)).toBeNull();
    expect(parseImportSource("https://github.com/acme/app/pull/45", ticketSystems)).toBeNull();
    expect(parseImportSource("https://github.com/acme/app/issues", ticketSystems)).toBeNull();
    expect(parseImportSource("https://example.com/browse", ticketSystems)).toBeNull();
    expect(parseImportSource("Fix PROJ-123 login", ticketSystems)).toBeNull();
    expect(parseImportSource("proj-123", ticketSystems)).toBeNull();
    expect(parseImportSource("UTF-8", ticketSystems)).toBeNull();
    expect(parseImportSource("", ticketSystems)).toBeNull();
  });

  it("gives a key two systems match to the first, and a URL to the system it belongs to", () => {
    expect(parseImportSource("ENG-4", [linear, jira])).toMatchObject({
      ref: { system: "linear", key: "ENG-4" },
    });
    expect(parseImportSource("https://linear.app/acme/issue/ENG-4/fix-it", [jira, linear])).toMatchObject({
      ref: { system: "linear", key: "ENG-4" },
    });
  });
});

describe("parsePlanMarkdown", () => {
  it("turns headings into phases and list items into steps", () => {
    const plan = parsePlanMarkdown(`# My plan

Some context here.

## Backend
- [x] Add migration
- [ ] Write service
  needs care with ordering
## Frontend
1. Build card
2. [~] Build panel
`);
    expect(plan).toEqual({
      context: "Some context here.",
      phases: [
        {
          title: "Backend",
          steps: [
            { title: "Add migration", status: "done" },
            { title: "Write service", status: "todo", notes: "needs care with ordering" },
          ],
        },
        {
          title: "Frontend",
          steps: [
            { title: "Build card", status: "todo" },
            { title: "Build panel", status: "in_progress" },
          ],
        },
      ],
    });
  });

  it("uses a single Plan phase without headings and nests sub-items as notes", () => {
    const plan = parsePlanMarkdown("- one\n  - detail a\n- two\n");
    expect(plan?.phases).toEqual([
      {
        title: "Plan",
        steps: [
          { title: "one", status: "todo", notes: "- detail a" },
          { title: "two", status: "todo" },
        ],
      },
    ]);
  });

  it("returns null when there are no steps", () => {
    expect(parsePlanMarkdown("just prose")).toBeNull();
  });

  it("reads back what planToMarkdown writes, with every status and notes of any shape", () => {
    const notes = "Why:\n\n- one\n  - deeper\n\n```sh\n# not a phase\n- not a step\n```\n\n## Nor this";
    const plan = [
      { title: "1. Build", steps: StepStatus.options.map((status) => ({ title: `[a] ${status}`, status, notes })) },
      { title: "Ship", steps: [{ title: "Tag it", status: "todo" as const, notes: null }] },
    ];
    expect(parsePlanMarkdown(planToMarkdown(plan))).toEqual({
      phases: [plan[0], { title: "Ship", steps: [{ title: "Tag it", status: "todo" }] }],
    });
    expect(planToMarkdown([])).toBe("");
  });

  it("keeps the steps after notes that leave a code block open, and a title's own #", () => {
    const steps = [
      { title: "One", status: "todo" as const, notes: "```sh\nls" },
      { title: "Two", status: "todo" as const, notes: null },
    ];
    expect(parsePlanMarkdown(planToMarkdown([{ title: "Port to C#", steps }]))?.phases).toEqual([
      {
        title: "Port to C#",
        steps: [
          { ...steps[0], notes: "```sh\nls\n```" },
          { title: "Two", status: "todo" },
        ],
      },
    ]);
    expect(parsePlanMarkdown("## Closed ##\n- a")?.phases[0]?.title).toBe("Closed");
  });
});

describe("TaskStatusInput", () => {
  it("reads the old idea status as backlog", () => {
    expect(TaskStatusInput.parse("idea")).toBe("backlog");
    expect(TaskStatusInput.parse("planned")).toBe("planned");
    expect(TaskStatus.safeParse("idea").success).toBe(false);
  });
});

describe("describeEpicRollup", () => {
  it("says how many are done and where the rest are", () => {
    const byStatus = { backlog: 1, planned: 0, in_progress: 2, review: 0, done: 2 };
    expect(describeEpicRollup({ total: 5, done: 2, byStatus })).toBe("2/5 done · 2 In Progress, 1 Backlog");
    expect(
      describeEpicRollup({ total: 0, done: 0, byStatus: { ...byStatus, backlog: 0, in_progress: 0, done: 0 } }),
    ).toBe("No tasks yet");
  });
});

describe("deriveEpicStatus", () => {
  const rollup = (byStatus: Partial<Record<TaskStatus, number>>) => {
    const counts = { backlog: 0, planned: 0, in_progress: 0, review: 0, done: 0, ...byStatus };
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    return { total, done: counts.done, byStatus: counts };
  };

  it("follows the furthest-back task, and is Backlog with none", () => {
    expect(deriveEpicStatus(rollup({}))).toBe("backlog");
    expect(deriveEpicStatus(rollup({ in_progress: 1, done: 2 }))).toBe("in_progress");
    expect(deriveEpicStatus(rollup({ review: 1, done: 2 }))).toBe("review");
    expect(deriveEpicStatus(rollup({ done: 3 }))).toBe("done");
  });

  it("holds a finished epic in Review while its branch is unmerged", () => {
    expect(deriveEpicStatus(rollup({ done: 3 }), true)).toBe("review");
    // Only the finished case changes: an epic with open tasks sits where they are, and an empty one in Backlog.
    expect(deriveEpicStatus(rollup({ in_progress: 1, done: 2 }), true)).toBe("in_progress");
    expect(deriveEpicStatus(rollup({}), true)).toBe("backlog");
  });
});

describe("awaitingBranchMerge", () => {
  const done = { total: 2, done: 2, byStatus: { backlog: 0, planned: 0, in_progress: 0, review: 0, done: 2 } };
  const unmerged = { merged: false, by: null, pr: null } as const;

  it("waits once every task is done and the branch hasn't merged", () => {
    expect(awaitingBranchMerge({ integrationMerge: unmerged, rollup: done, resolution: null })).toBe(true);
  });

  it("waits for nothing once the epic is closed", () => {
    expect(awaitingBranchMerge({ integrationMerge: unmerged, rollup: done, resolution: "wont_do" })).toBe(false);
  });
});

describe("epicBranchMerge", () => {
  const branch = "epic/7-checkout";
  const pr = (state: PrSnapshot["state"], headRef: string | null, number = 1): TaskLink => ({
    id: `pr-${number}`,
    taskId: "epic",
    kind: "pr",
    url: `https://github.com/o/r/pull/${number}`,
    label: null,
    syncedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ref: { host: "github.com", repo: "o/r", number },
    snapshot: { state, headRef } as PrSnapshot,
  });
  const epic = {
    kind: "epic" as const,
    delivery: "integration" as const,
    integrationBranch: branch,
    integrationMergedAt: null,
  };

  it("is null unless the epic uses integration delivery", () => {
    expect(epicBranchMerge({ ...epic, delivery: "main", integrationBranch: null }, [])).toBeNull();
    expect(epicBranchMerge({ ...epic, delivery: null, integrationBranch: null }, [])).toBeNull();
    expect(epicBranchMerge({ ...epic, kind: "task" }, [])).toBeNull();
  });

  it("waits until a PR from the branch has merged", () => {
    expect(epicBranchMerge(epic, [])).toEqual({ merged: false, by: null, pr: null });
    const open = epicBranchMerge(epic, [pr("draft", branch, 4)]);
    expect(open).toEqual({ merged: false, by: null, pr: { host: "github.com", repo: "o/r", number: 4 } });
    expect(epicBranchMerge(epic, [pr("merged", branch, 4)])).toEqual({ merged: true, by: "pr", pr: open!.pr });
    // A fork's branch of the same name isn't the epic's.
    const fork = pr("merged", branch, 5) as Extract<TaskLink, { kind: "pr" }>;
    fork.snapshot!.isCrossRepository = true;
    expect(epicBranchMerge(epic, [fork])).toEqual({ merged: false, by: null, pr: null });
  });

  describe("on a branch that existed already", () => {
    const adopted = { ...epic, integrationBranchAdopted: true };
    const at = (state: PrSnapshot["state"], number: number, over: Partial<PrSnapshot> = {}): TaskLink => {
      const link = pr(state, branch, number) as Extract<TaskLink, { kind: "pr" }>;
      return { ...link, snapshot: { ...link.snapshot!, baseRef: "main", defaultBranch: "main", ...over } };
    };
    const [before, after] = ["2026-10-01T10:00:00Z", "2026-10-03T10:00:00Z"];
    const workIn = "2026-10-02T10:00:00Z";

    it("counts a merge only once the last of the epic's work had gone in", () => {
      const earlier = at("merged", 4, { mergedAt: before });
      expect(epicBranchMerge(adopted, [earlier], workIn)).toMatchObject({ merged: false, pr: { number: 4 } });
      expect(epicBranchMerge(adopted, [earlier, at("open", 9)], workIn)).toMatchObject({
        merged: false,
        pr: { number: 9 },
      });
      const release = at("merged", 9, { mergedAt: after });
      expect(epicBranchMerge(adopted, [earlier, release], workIn)).toMatchObject({ merged: true, pr: { number: 9 } });
      // More work went in after that release: it takes another one.
      expect(epicBranchMerge(adopted, [earlier, release], "2026-10-04T10:00:00Z")?.merged).toBe(false);
      // With none of the epic's work seen going in, nothing says what the merge took.
      expect(epicBranchMerge(adopted, [release], null)?.merged).toBe(false);
      expect(epicBranchMerge({ ...epic }, [earlier], workIn)?.merged).toBe(true);
    });

    it("leaves out its pull requests into any other branch than the default one", () => {
      const elsewhere = at("merged", 5, { mergedAt: after, baseRef: "staging" });
      expect(epicBranchMerge(adopted, [elsewhere], workIn)).toEqual({ merged: false, by: null, pr: null });
      const open = at("open", 6, { baseRef: "staging" });
      expect(epicBranchMerge(adopted, [open], workIn)?.pr).toBeNull();
    });

    it("reads when the epic's work last went in off its tasks' pull requests", () => {
      const into = (number: number, baseRef: string, mergedAt: string) => at("merged", number, { baseRef, mergedAt });
      const links = [into(1, branch, workIn), into(2, branch, before), into(3, "main", after), at("open", 4)];
      expect(lastMergeInto(branch, links)).toBe(workIn);
      expect(lastMergeInto("release/2", links)).toBeNull();
    });
  });

  it("ignores PRs from other branches, and a closed one that never merged", () => {
    expect(epicBranchMerge(epic, [pr("merged", "task/9", 2)])?.merged).toBe(false);
    expect(epicBranchMerge(epic, [pr("closed", branch, 3)])?.merged).toBe(false);
    expect(epicBranchMerge(epic, [pr("closed", branch, 3), pr("merged", branch, 5)])).toMatchObject({
      merged: true,
      pr: { number: 5 },
    });
  });

  it("counts a manual mark, keeping the PR it was waiting for", () => {
    expect(epicBranchMerge({ ...epic, integrationMergedAt: "2026-01-02T00:00:00.000Z" }, [])).toEqual({
      merged: true,
      by: "manual",
      pr: null,
    });
    expect(
      epicBranchMerge({ ...epic, integrationMergedAt: "2026-01-02T00:00:00.000Z" }, [pr("open", branch, 4)]),
    ).toMatchObject({ merged: true, by: "manual", pr: { number: 4 } });
  });
});

describe("epic delivery helpers", () => {
  it("names an epic's branch from its number and title", () => {
    expect(epicBranchName({ number: 12, title: "One-page checkout!" })).toBe("epic/12-one-page-checkout");
    expect(epicBranchName({ number: 3, title: "Café ✨" })).toBe("epic/3-cafe");
    expect(epicBranchName({ number: 5, title: "???" })).toBe("epic/5");
    expect(epicBranchName({ number: 6, title: "a".repeat(80) })).toBe(`epic/6-${"a".repeat(40)}`);
  });

  const child = (id: string, status: TaskStatus, over: Record<string, unknown> = {}) => ({
    id,
    number: Number(id),
    status,
    resolution: null,
    archivedAt: null,
    blockedBy: [] as Array<{ id: string; number: number; title: string; status: TaskStatus; archived: boolean }>,
    ...over,
  });
  const epic = { kind: "epic" as const, delivery: null, archivedAt: null, status: "planned" as const };

  it("asks about delivery for related or plentiful tasks, until a delivery is chosen", () => {
    const blocker = { id: "1", number: 1, title: "A", status: "planned" as const, archived: false };
    const related = [child("1", "planned"), child("2", "backlog", { blockedBy: [blocker] })];
    expect(deliveryHintApplies(epic, related)).toBe(true);
    expect(deliveryHintApplies(epic, [child("1", "planned"), child("2", "backlog")])).toBe(false);
    expect(
      deliveryHintApplies(
        epic,
        ["1", "2", "3"].map((id) => child(id, "planned")),
      ),
    ).toBe(true);
    expect(deliveryHintApplies({ ...epic, delivery: "main" }, related)).toBe(false);
    expect(deliveryHintApplies({ ...epic, status: "done" }, related)).toBe(false);
  });

  it("counts tasks past Planned as started, but not closed ones", () => {
    const started = startedEpicTasks([
      child("1", "planned"),
      child("2", "in_progress"),
      child("3", "done"),
      child("4", "done", { resolution: "wont_do" }),
      child("5", "review", { archivedAt: "2026-01-01T00:00:00Z" }),
    ]);
    expect(started.map((c) => c.id)).toEqual(["2", "3"]);
  });

  it("counts no task that goes elsewhere, nor a person's to-do, as started on the epic's delivery", () => {
    const started = startedEpicTasks([
      child("1", "in_progress", { targetBranch: "release/2" }),
      child("2", "in_progress", { manual: true }),
      child("3", "review", { targetBranch: null, manual: false }),
    ]);
    expect(started.map((c) => c.id)).toEqual(["3"]);
  });

  it("finds a Done task's code on its epic's branch only until that branch merges", () => {
    const task = { kind: "task" as const, status: "done" as const, resolution: null, integrationBranch: "epic/3-x" };
    const open = { integrationMerge: { merged: false, by: null, pr: null } };
    expect(codeBranch(task, open)).toBe("epic/3-x");
    expect(codeBranch(task, { integrationMerge: { merged: true, by: "manual", pr: null } })).toBeNull();
    expect(codeBranch(task, undefined)).toBeNull();
    expect(codeBranch({ ...task, status: "review" }, open)).toBeNull();
    expect(codeBranch({ ...task, resolution: "wont_do" }, open)).toBeNull();
    expect(codeBranch({ ...task, integrationBranch: null }, open)).toBeNull();
    // Its own target wins over the epic's branch, so the epic's merge says nothing about it.
    expect(codeBranch({ ...task, targetBranch: "develop" }, open)).toBeNull();
  });

  it("finds a Done task's code on its target branch until that branch merges into the default one", () => {
    const merged = (over: Partial<PrSnapshot>): TaskLink =>
      ({
        kind: "pr",
        snapshot: {
          state: "merged",
          baseRef: "develop",
          defaultBranch: "main",
          mergedAt: "2026-10-02T10:00:00Z",
          ...over,
        },
      }) as TaskLink;
    const task = {
      kind: "task" as const,
      status: "done" as const,
      resolution: null,
      integrationBranch: null,
      targetBranch: "develop" as string | null,
      links: [merged({})],
    };
    expect(codeBranch(task, null)).toBe("develop");
    expect(codeBranch({ ...task, targetBranch: null, projectTargetBranch: "develop" }, null)).toBe("develop");
    expect(codeBranch({ ...task, targetBranch: null }, null)).toBeNull();
    expect(codeBranch({ ...task, status: "review" }, null)).toBeNull();
    expect(codeBranch({ ...task, resolution: "duplicate" }, null)).toBeNull();
    expect(codeBranch({ ...task, links: [merged({ reachedDefaultAt: "2026-10-03T10:00:00Z" })] }, null)).toBeNull();
    // The target is the default branch by another way, or the base went unread.
    expect(codeBranch({ ...task, links: [merged({ defaultBranch: "develop" })] }, null)).toBeNull();
    expect(codeBranch({ ...task, links: [merged({ defaultBranch: undefined })] }, null)).toBeNull();
    // The last one merged says where the work is now.
    const later = merged({ baseRef: "main", mergedAt: "2026-10-05T10:00:00Z" });
    expect(codeBranch({ ...task, links: [later, merged({})] }, null)).toBeNull();
    expect(codeBranch({ ...task, links: [merged({ tookWork: true, baseRef: "main" }), merged({})] }, null)).toBeNull();
    // Into where the task goes, whatever else merged later.
    const docs = merged({ baseRef: "docs", mergedAt: "2026-10-05T10:00:00Z" });
    expect(codeBranch({ ...task, links: [merged({}), docs] }, null)).toBe("develop");

    // Another repository's merge says nothing of it, unless it was noted as taking the work there.
    const other = {
      ...merged({ baseRef: "main", mergedAt: "2026-10-05T10:00:00Z" }),
      ref: { host: "github.com", repo: "o/docs", number: 3 },
    } as TaskLink;
    const own = { ...merged({}), ref: { host: "github.com", repo: "o/r", number: 1 } } as TaskLink;
    expect(codeBranch({ ...task, links: [own, other] }, null, "github.com/o/r")).toBe("develop");
    expect(codeBranch({ ...task, links: [other] }, null, "github.com/o/r")).toBeNull();
    expect(codeBranch({ ...task, links: [own] }, null, null)).toBeNull();
    expect(codeBranch({ ...task, links: [merged({ tookWork: true })] }, null, null)).toBe("develop");

    // The merge that took the work is what counts, not where the settings send the task since.
    const took = merged({ tookWork: true });
    expect(codeBranch({ ...task, targetBranch: null, links: [took] }, null)).toBe("develop");
    expect(codeBranch({ ...task, targetBranch: "release/2", links: [docs, took] }, null)).toBe("develop");
    // One merged straight into the default branch isn't on its epic's branch, and one there is until the epic merges.
    const inEpic = { ...task, targetBranch: null, integrationBranch: "epic/3-x" };
    const open = { integrationMerge: { merged: false, by: null, pr: null } };
    expect(codeBranch({ ...inEpic, links: [merged({ tookWork: true, baseRef: "main" })] }, open)).toBeNull();
    const intoEpic = { ...inEpic, links: [merged({ tookWork: true, baseRef: "epic/3-x" })] };
    expect(codeBranch(intoEpic, open)).toBe("epic/3-x");
    expect(codeBranch(intoEpic, { integrationMerge: { merged: true, by: "manual", pr: null } })).toBeNull();
    // Out of the epic since, its branch is a branch like any other.
    expect(codeBranch({ ...intoEpic, integrationBranch: null }, null)).toBe("epic/3-x");
  });

  it("keeps a released task off its epic's branch when more goes in after, on a branch that existed already", () => {
    const pr = (repo: string, over: Partial<PrSnapshot>) =>
      ({
        kind: "pr",
        ref: { host: "github.com", repo, number: 1 },
        snapshot: { state: "merged", baseRef: "develop", defaultBranch: "main", ...over },
      }) as TaskLink;
    const at = (day: number) => `2026-10-0${day}T10:00:00Z`;
    const taskIn = (day: number, over: Partial<PrSnapshot> = {}) => ({
      kind: "task" as const,
      status: "done" as const,
      resolution: null,
      integrationBranch: "develop",
      integrationBranchAdopted: true,
      links: [pr("o/r", { mergedAt: at(day), tookWork: true, ...over })],
    });
    const release = (repo: string, over: Partial<PrSnapshot> = {}) =>
      pr(repo, { headRef: "develop", baseRef: "main", mergedAt: at(3), ...over });
    const waiting = (...links: TaskLink[]) => ({ integrationMerge: { merged: false, by: null, pr: null }, links });
    expect(codeBranch(taskIn(1), waiting(release("O/R")))).toBeNull();
    expect(codeBranch(taskIn(5), waiting(release("o/r")))).toBe("develop");
    expect(codeBranch(taskIn(1), waiting(release("o/other"), release("o/r", { isCrossRepository: true })))).toBe(
      "develop",
    );
    // The release was never linked on the epic: the poller found it.
    expect(codeBranch(taskIn(1, { reachedDefaultAt: at(3) }), waiting())).toBeNull();
    // The board's own branch merges once, for all of it.
    expect(codeBranch({ ...taskIn(1), integrationBranchAdopted: false }, waiting(release("o/r")))).toBe("develop");
  });
});

describe("project scope", () => {
  const order = ["a", "b", "c"];

  it("reads a legacy single id as a list of one", () => {
    expect(parseProjectScope("b")).toEqual(["b"]);
    expect(parseProjectScope("b", order)).toEqual(["b"]);
  });

  it("drops blanks and repeats, and with the project list unknown ids and the order of the ids", () => {
    expect(parseProjectScope(" c, ,a,c")).toEqual(["c", "a"]);
    expect(parseProjectScope("c,gone,a", order)).toEqual(["a", "c"]);
    expect(parseProjectScope(undefined, order)).toEqual([]);
  });

  it("writes the ids in lane order and round-trips", () => {
    const value = formatProjectScope(["c", "a"], order);
    expect(value).toBe("a,c");
    expect(parseProjectScope(value, order)).toEqual(["a", "c"]);
  });

  it("is the whole board when nothing, or every project, is ticked", () => {
    expect(formatProjectScope([], order)).toBeUndefined();
    expect(formatProjectScope(["c", "b", "a"], order)).toBeUndefined();
    expect(formatProjectScope(["gone"], order)).toBeUndefined();
  });
});

describe("machine names", () => {
  it("makes a folder-safe default from the host name", () => {
    expect(machineNameFrom("Alex's MacBook Pro.local")).toBe("Alex-s-MacBook-Pro.local");
    expect(machineNameFrom("-desk")).toBe("desk");
    expect(machineNameFrom("")).toBe("machine");
    expect(machineNameFrom("tasks")).toBe("machine");
    expect(machineNameFrom("laptop.")).toBe("laptop");
    expect(machineNameFrom("NUL")).toBe("machine");
  });

  it("accepts folder-safe names only", () => {
    expect(MachineName.safeParse("work-laptop").success).toBe(true);
    expect(MachineName.safeParse(".git").success).toBe(false);
    expect(MachineName.safeParse("a/b").success).toBe(false);
    expect(MachineName.safeParse("Events").success).toBe(false);
    expect(MachineName.safeParse("backup.json").success).toBe(false);
    expect(MachineName.safeParse("Settings.JSON").success).toBe(false);
    expect(MachineName.safeParse("con").success).toBe(false);
    expect(MachineName.safeParse("COM1.local").success).toBe(false);
    expect(MachineName.safeParse("laptop.").success).toBe(false);
    expect(MachineName.safeParse("console").success).toBe(true);
  });
});

describe("githubRepositoryOf", () => {
  it.each([
    "kay/board-backup",
    "https://github.com/kay/board-backup",
    "https://github.com/kay/board-backup.git",
    "https://github.com/kay/board-backup/settings/keys?x=1",
    "github.com/kay/board-backup/",
    "git@github.com:kay/board-backup.git",
    "ssh://git@github.com/kay/board-backup.git",
    "  https://www.github.com/kay/board-backup#readme ",
  ])("reads %s", (text) => {
    expect(githubRepositoryOf(text)).toEqual({ owner: "kay", repo: "board-backup" });
  });

  it.each(["", "kay", "https://gitlab.com/kay/board", "https://github.com/kay", "kay/..", "a/b/c", "-o/x y"])(
    "refuses %j",
    (text) => expect(githubRepositoryOf(text)).toBeNull(),
  );
});
