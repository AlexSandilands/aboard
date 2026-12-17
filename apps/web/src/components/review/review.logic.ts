import {
  BUILTIN_REVIEW_SKILL_NAME,
  isGatingSeverity,
  reviewFixedAtLimit,
  type FindingSeverity,
  type ReviewFinding,
  type ReviewSkillRef,
  type SkillInfo,
  type TaskDetail,
  type TaskReview,
  type TaskReviewSummary,
} from "@repo/contracts";

type BadgeVariant = "info" | "warning" | "error" | "success" | "outline";

/** Mid-loop states read as information; ones that need the user read as warnings or errors. */
export function reviewBadgeVariant(summary: TaskReviewSummary): BadgeVariant {
  switch (summary.state) {
    case "pending":
    case "running":
      return "info";
    // Fixed at the round limit, no round is left to re-review it: nothing to wait for, nothing to do.
    case "fixed":
      return reviewFixedAtLimit(summary) ? "outline" : "info";
    case "changes_requested":
    case "stalled":
    case "stuck":
      return "warning";
    case "failed":
      return "error";
    case "clean":
      return "success";
  }
}

export const SEVERITY_VARIANT: Record<FindingSeverity, BadgeVariant> = {
  blocking: "error",
  major: "warning",
  minor: "outline",
  nit: "outline",
};

/** "src/a.ts:12", "src/a.ts", or null. */
export function findingLocation(finding: Pick<ReviewFinding, "file" | "line">): string | null {
  if (!finding.file) return null;
  return finding.line ? `${finding.file}:${finding.line}` : finding.file;
}

/**
 * Findings worth showing for a round: the latest round shows everything, earlier rounds only what is still
 * open (the rest is history the Logbook already has).
 */
export function visibleFindings(review: TaskReview, isLatest: boolean): ReviewFinding[] {
  return isLatest ? review.findings : review.findings.filter((f) => f.status === "open");
}

/** Open gating findings first, then by severity, then the round order. */
export function sortFindings(findings: ReadonlyArray<ReviewFinding>): ReviewFinding[] {
  const rank = (f: ReviewFinding) =>
    (f.status === "open" ? 0 : 10) + ["blocking", "major", "minor", "nit"].indexOf(f.severity);
  return [...findings].sort((a, b) => rank(a) - rank(b));
}

export const hasOpenGating = (findings: ReadonlyArray<ReviewFinding>): boolean =>
  findings.some((f) => f.status === "open" && isGatingSeverity(f.severity));

// ── The task's controls ──────────────────────────────────────────────────

export interface ReviewControls {
  /** Copy prompt: the loop to paste into any agent session. */
  copyPrompt: boolean;
  /** Run review: only while a machine holds the task, where its checkout is and its reviewer runs (the server refuses otherwise). */
  runReview: boolean;
  /** A round is already waiting or being reviewed, so Run review would open nothing new. */
  runBusy: boolean;
  /** The Auto-review switch and reviewer model: a closed task or one for a person gets no new round. */
  settings: boolean;
}

export function reviewControls(task: Pick<TaskDetail, "manual" | "resolution" | "hold" | "reviews">): ReviewControls {
  const latest = task.reviews.at(-1);
  return {
    copyPrompt: !task.manual,
    runReview: !task.manual && Boolean(task.hold),
    runBusy: latest?.status === "pending" || latest?.status === "running",
    settings: !task.manual && task.resolution === null,
  };
}

/** What the section says before the first round. */
export function notReviewedText(autoReviewOn: boolean, held: boolean): string {
  if (autoReviewOn) return "Not reviewed yet. A review round opens when the task moves to Review.";
  return held
    ? "Not reviewed yet. Turn auto-review on, or run a review now."
    : "Not reviewed yet. Turn auto-review on, or run a review once a machine has the task.";
}

// ── Skill picker ─────────────────────────────────────────────────────────

/**
 * Select values: "builtin", or "skill:<name>" in lower case. A skill is chosen by its name, as the server finds it
 * (`services.skills`, or the agent's own skills folder): the board's own have no file on Cortex, so their path is only
 * where a machine keeps them. The list names each skill once, in any case.
 */
export function skillKey(skill: ReviewSkillRef | null): string {
  if (!skill) return "inherit";
  return skill.source === "builtin" ? "builtin" : `skill:${skill.name.toLowerCase()}`;
}

export interface SkillOption {
  value: string;
  label: string;
  /** Where it comes from, shown muted next to the name. */
  detail: string;
  skill: ReviewSkillRef | null;
}

/**
 * Options for a skill select: optionally "inherit" (project override), the built-in skill, then the skills the board
 * and its machines have. A configured skill that is no longer among them stays listed so the select can show it.
 */
export function skillOptions(
  discovered: ReadonlyArray<SkillInfo>,
  current: ReviewSkillRef | null,
  opts: { inheritLabel?: string; builtinLabel?: string } = {},
): SkillOption[] {
  const options: SkillOption[] = [];
  if (opts.inheritLabel !== undefined) {
    options.push({ value: "inherit", label: opts.inheritLabel, detail: "", skill: null });
  }
  options.push({
    value: "builtin",
    label: opts.builtinLabel ?? BUILTIN_REVIEW_SKILL_NAME,
    detail: "Built in",
    skill: { source: "builtin" },
  });
  for (const s of discovered) {
    const ref = { source: s.source, name: s.name, path: s.path };
    // A name listed twice (a project's skill and the user's) is the first one's.
    if (options.some((o) => o.value === skillKey(ref))) continue;
    options.push({
      value: skillKey(ref),
      label: s.name,
      detail: s.root,
      skill: ref,
    });
  }
  if (current && current.source !== "builtin" && !options.some((o) => o.value === skillKey(current))) {
    options.push({ value: skillKey(current), label: current.name, detail: "Not found", skill: current });
  }
  return options;
}
