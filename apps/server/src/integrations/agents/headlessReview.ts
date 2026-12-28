import type { RunModelUsage } from "../usage/runUsage.ts";
import {
  type AgentHarness,
  BUILTIN_REVIEW_SKILL_BODY,
  type CliEffort,
  FindingSeverity,
  type ReviewFindingInput,
  type ReviewBriefSkill,
  requestLockdown,
} from "@repo/contracts";
import { z } from "zod";
import { RUN_SERVER_NAME } from "../../mcp/runTokens.ts";
import {
  type AgentArgsInput,
  ISOLATED_TOOLS,
  isolationArgs,
  READ_ONLY_DENIED,
  type RunAgent,
} from "./headlessAgent.ts";
import { asHeadlessExecutor, type HeadlessExecutor } from "./headlessExecutor.ts";
import { runStructured } from "./structuredRun.ts";

// The board's own reviewer: a headless CLI on the board reviewer's provider (`claude -p` or `codex exec`), read-only
// and held apart from the user's MCP servers, returning its findings as structured output for the board to record. A
// fallback for rounds no agent runs.

export const REVIEW_TIMEOUT_MS = 20 * 60_000;

/** What `--json-schema` asks the reviewer to return. */
export const REVIEW_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "One paragraph: overall verdict and the main risks." },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          severity: { type: "string", enum: FindingSeverity.options },
          title: { type: "string" },
          file: { type: "string", description: "Repo-relative path." },
          line: { type: "integer", minimum: 1 },
          body: { type: "string" },
          suggestion: { type: "string" },
        },
        required: ["severity", "title"],
      },
    },
  },
  required: ["summary", "findings"],
} as const;

export function headlessArgs(
  model: string | null = null,
  effort: CliEffort | null = null,
  /** Folders outside the checkout the reviewer may read, such as the task's screenshots. */
  addDirs: readonly string[] = [],
  /** The board's folder tools, where its git history comes from: it has no shell. */
  runTools: AgentArgsInput["runTools"] | null = null,
): string[] {
  return [
    "-p",
    "--output-format",
    "json",
    ...(model ? ["--model", model] : []),
    ...(effort ? ["--effort", effort] : []),
    "--json-schema",
    JSON.stringify(REVIEW_OUTPUT_SCHEMA),
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    ...ISOLATED_TOOLS,
    ...(runTools ? [`mcp__${RUN_SERVER_NAME}`] : []),
    "--disallowedTools",
    ...READ_ONLY_DENIED,
    ...(addDirs.length ? ["--add-dir", ...addDirs] : []),
    // None of the user's MCP servers: their config may register this board, and the reviewer must not record twice.
    ...isolationArgs(runTools),
    "--no-session-persistence",
  ];
}

export interface HeadlessPromptInput {
  taskNumber: number | string;
  round: number;
  /** The task as get_task renders it: description, plan, notes and earlier rounds' findings. */
  taskText: string;
  skill: ReviewBriefSkill;
  /** What the work is read against (`reviewBase`); null for the default branch. */
  baseRef: string | null;
  /** Whether the task has images attached (listed in `taskText` with their paths): the reviewer opens them. */
  hasImages?: boolean;
}

/** The headless reviewer has no board tools, so the task comes inline and the findings go out as JSON. */
export function headlessPrompt({
  taskNumber,
  round,
  taskText,
  skill,
  baseRef,
  hasImages,
}: HeadlessPromptInput): string {
  const base = baseRef ?? "origin/HEAD (fall back to origin/main or main)";
  return [
    `Review the changes for task #${taskNumber}, review round ${round}. You are working in the task's checkout.`,
    // No CLI here takes a `$(...)` substitution (some call a tool per git command), so the fork point is its own step.
    `Find where the branch forked with \`git merge-base HEAD ${base}\`, then read the changes with \`git diff <that commit>\` and \`git status\` for uncommitted work. Run each git command on its own. Don't edit any files.`,
    ...(hasImages
      ? [
          "The task has images, listed under Images in the task text with their file paths. Some may be the bug report's own picture; the author's captures are the ones written into the plan steps' notes. Open each one (with the Read tool, or your own way of viewing an image) and look at it: record a finding for any that shows a visual bug, or when the states the change introduced aren't covered, and a major one for a ui task with no capture in its steps.",
        ]
      : []),
    "Return your result as the structured output: a summary and one finding per problem (an empty list when the change is clean).",
    "",
    reviewSkillText(skill),
    "",
    "The task:",
    "---",
    taskText,
    "---",
  ].join("\n");
}

/**
 * How to review: the built-in skill, or the board's chosen one's text, inline. A skill only the machine has isn't
 * pointed at: it lives outside the checkout, where a locked-down run can't read, so the built-in one stands in.
 */
function reviewSkillText(skill: ReviewBriefSkill): string {
  switch (skill.source) {
    case "builtin":
      return BUILTIN_REVIEW_SKILL_BODY.trim();
    case "board":
      return [
        `How to review: follow the skill "${skill.name}" below, but return your result as the structured output instead of calling any tools to record it.`,
        "",
        skill.body,
      ].join("\n");
    case "machine":
      return [
        `The review skill "${skill.name}" is the machine's own, not one of the board's, so its text can't be given here; follow the built-in one:`,
        "",
        BUILTIN_REVIEW_SKILL_BODY.trim(),
      ].join("\n");
  }
}

/** The reviewer's answer, checked. */
export const ReviewOutput = z.object({
  summary: z.string(),
  findings: z.array(
    z.object({
      severity: FindingSeverity,
      title: z.string().min(1),
      file: z.string().optional(),
      line: z.number().int().positive().optional(),
      body: z.string().optional(),
      suggestion: z.string().optional(),
    }),
  ),
});

export interface HeadlessReview {
  summary: string;
  findings: ReviewFindingInput[];
  costUsd: number | null;
  /** Tokens by model, as the reviewer's output reports them; absent from fakes. */
  usage?: RunModelUsage[];
  /** The commit reviewed, as the machine that ran it could tell (fleet/runner/reviewOperation.ts). */
  headSha?: string | null;
}

export interface HeadlessJob {
  /** The board reviewer's provider, as the resolver picked it; Claude Code when absent. */
  provider?: AgentHarness;
  cli: string | null;
  cwd: string;
  prompt: string;
  /** As `--model` takes it; null keeps the CLI's default. */
  model: string | null;
  /** As `--effort` takes it; absent or null keeps the CLI's default. */
  effort?: CliEffort | null;
  /** Extra folders the reviewer may read, as `--add-dir` takes them. */
  addDirs?: readonly string[];
  /** Ends the reviewer's process and what it started. */
  signal?: AbortSignal;
  /** Awaited right before the reviewer's process starts: a machine's start lease (ADR 0048). */
  beforeStart?: () => Promise<void>;
}

export type RunHeadless = (job: HeadlessJob) => Promise<HeadlessReview>;

/**
 * The headless review on the job's provider, through the headless executor seam. Claude Code keeps its own argv
 * (headlessArgs: extra folders from readDirs, no push deny rules or `--session-id`), held to reading by the same flags
 * as a PR review (isolationArgs). Any other driver runs read-only and isolated (no writes, no network, none of
 * the user's MCP servers), with no session kept, and still receives `readDirs` for the task's screenshot folders.
 */
export function createHeadlessReviewer(executor?: HeadlessExecutor | RunAgent): RunHeadless {
  const exec = asHeadlessExecutor(executor);
  return async ({ provider = "claude-code", cli, cwd, prompt, model, effort, addDirs, signal, beforeStart }) => {
    const { output, costUsd, usage } = await runStructured({
      executor: exec,
      driver: exec.driverFor(provider),
      cli,
      cwd,
      ...(addDirs?.length ? { readDirs: addDirs } : {}),
      prompt,
      timeoutMs: REVIEW_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
      ...(beforeStart ? { beforeStart } : {}),
      input: {
        ...requestLockdown("boardReviewer"),
        ephemeral: true,
        sessionId: "",
        model,
        effort: effort ?? null,
        defaultBranch: null,
        outputSchema: REVIEW_OUTPUT_SCHEMA,
      },
      ...(provider === "claude-code"
        ? { args: (input, readDirs) => headlessArgs(model, effort, readDirs, input.runTools) }
        : {}),
      schema: ReviewOutput,
      what: "review",
    });
    return { summary: output.summary, findings: output.findings, costUsd, usage };
  };
}
