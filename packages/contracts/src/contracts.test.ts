import { describe, expect, it } from "vitest";
import {
  awaitingBranchMerge,
  deriveAttention,
  deriveEpicStatus,
  sessionHealth,
  isRunningSession,
  type AgentSessionStatus,
  type AttentionDismissal,
  type AttentionInput,
  type T3ThreadStatus,
  epicBranchMerge,
  type PrSnapshot,
  type TaskLink,
  normalizeWorkspaceKey,
  parsePlanMarkdown,
  planToMarkdown,
  PROJECT_ICON_IMAGE_MAX_LENGTH,
  ProjectIcon,
  type PlanPhase,
  StepStatus,
} from "./index.ts";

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

describe("normalizeWorkspaceKey", () => {
  it("normalizes Windows paths case-insensitively", () => {
    expect(normalizeWorkspaceKey("C:\\Code\\T3Code\\")).toBe("c:/code/t3code");
    expect(normalizeWorkspaceKey("c:/code/t3code")).toBe("c:/code/t3code");
  });
});

describe("ProjectIcon image", () => {
  const ok = (dataUrl: string) => ProjectIcon.safeParse({ kind: "image", dataUrl }).success;

  it("rejects SVG, remote URLs, non-base64 payloads and oversized values", () => {
    expect(ok("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);
    expect(ok("https://example.com/icon.png")).toBe(false);
    expect(ok("data:image/png,<svg onload=alert(1)>")).toBe(false);
    expect(ok(`data:image/png;base64,${"A".repeat(PROJECT_ICON_IMAGE_MAX_LENGTH)}`)).toBe(false);
  });
});

describe("parsePlanMarkdown", () => {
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

  it("waits until a PR from the branch has merged", () => {
    expect(epicBranchMerge(epic, [])).toEqual({ merged: false, by: null, pr: null });
    const open = epicBranchMerge(epic, [pr("draft", branch, 4)]);
    expect(open).toEqual({ merged: false, by: null, pr: { host: "github.com", repo: "o/r", number: 4 } });
    expect(epicBranchMerge(epic, [pr("merged", branch, 4)])).toEqual({ merged: true, by: "pr", pr: open!.pr });
    // Nor does it count when another branch's merged, or its own was closed.
    expect(epicBranchMerge(epic, [pr("merged", "task/9", 2), pr("closed", branch, 3)])?.merged).toBe(false);
    // A fork's branch of the same name isn't the epic's.
    const fork = pr("merged", branch, 5) as Extract<TaskLink, { kind: "pr" }>;
    fork.snapshot!.isCrossRepository = true;
    expect(epicBranchMerge(epic, [fork])).toEqual({ merged: false, by: null, pr: null });
  });

  it("keeps an epic in Review while its tasks are done and its branch isn't merged", () => {
    const rollup = { total: 2, done: 2, byStatus: { backlog: 0, planned: 0, in_progress: 0, review: 0, done: 2 } };
    const waits = (merged: boolean, resolution: "wont_do" | null = null) =>
      awaitingBranchMerge({ integrationMerge: { merged, by: null, pr: null }, rollup, resolution });
    expect([waits(false), waits(true), waits(false, "wont_do")]).toEqual([true, false, false]);
    expect([deriveEpicStatus(rollup, true), deriveEpicStatus(rollup)]).toEqual(["review", "done"]);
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
  });
});
