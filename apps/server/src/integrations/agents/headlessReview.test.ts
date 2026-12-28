import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { RunToolScope } from "../../mcp/runTokens.ts";
import type { AgentJob } from "./headlessAgent.ts";
import { createHeadlessExecutor } from "./headlessExecutor.ts";
import { createHeadlessReviewer, headlessArgs, headlessPrompt } from "./headlessReview.ts";

const codexAnswer = (text: string) =>
  [
    JSON.stringify({ type: "thread.started", thread_id: "0199a213-81c0-7800-8aa1-bbab2a035a53" }),
    JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text } }),
    JSON.stringify({ type: "turn.completed" }),
  ].join("\n");

/** An executor whose Claude Code process is `answer`, with run tools to mint. */
const claudeReviewer = (answer: (job: AgentJob) => string, scopes: RunToolScope[] = []) =>
  createHeadlessReviewer(
    createHeadlessExecutor({
      runAgent: async (job) => answer(job),
      runTools: {
        mint: (_runId, scope) => {
          scopes.push(scope);
          return { url: "http://127.0.0.1:1/mcp/run", token: "t", revoke: () => {} };
        },
      },
    }),
  );

describe("headless review", () => {
  it("runs read-only, without MCP servers, with no spend limit", () => {
    const args = headlessArgs();
    expect(args).toEqual(expect.arrayContaining(["-p", "--strict-mcp-config", "--no-session-persistence"]));
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(args).not.toContain("--max-budget-usd");
    expect(args.slice(args.indexOf("--disallowedTools") + 1, args.indexOf("--disallowedTools") + 5)).toEqual([
      "Edit",
      "Write",
      "NotebookEdit",
      "Bash(git *--output*)",
    ]);
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
    expect(JSON.parse(args[args.indexOf("--json-schema") + 1]!)).toMatchObject({ required: ["summary", "findings"] });
  });

  it("passes the chosen model and effort, and neither otherwise", () => {
    const args = headlessArgs("sonnet", "high");
    expect(args[args.indexOf("--model") + 1]).toBe("sonnet");
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
    expect(headlessArgs("sonnet")).not.toContain("--effort");
    expect(headlessArgs(null)).not.toContain("--model");
    expect(headlessArgs()).not.toContain("--model");
    expect(headlessArgs(null, null)).not.toContain("--effort");
  });

  it("may read the folders it is given, and none otherwise", () => {
    const args = headlessArgs(null, null, ["/data/attachments/t1"]);
    expect(args.slice(args.indexOf("--add-dir"), args.indexOf("--add-dir") + 2)).toEqual([
      "--add-dir",
      "/data/attachments/t1",
    ]);
    expect(headlessArgs()).not.toContain("--add-dir");
  });

  it("tells the reviewer to open the screenshots only when the task has some", () => {
    const input = {
      taskNumber: 7,
      round: 1,
      taskText: "#7",
      skill: { source: "builtin" as const },
      baseRef: null,
    };
    expect(headlessPrompt({ ...input, hasImages: true })).toContain("Open each one (with the Read tool");
    expect(headlessPrompt(input)).not.toContain("The task has images");
  });

  it("puts the task inline and diffs against the base branch", () => {
    const prompt = headlessPrompt({
      taskNumber: 7,
      round: 2,
      taskText: "#7 Add exports [Review]",
      skill: { source: "machine", name: "review-loop" },
      baseRef: "origin/main",
    });
    expect(prompt).toContain("review round 2");
    expect(prompt).toContain("`git merge-base HEAD origin/main`");
    expect(prompt.split("\n").find((l) => l.includes("git merge-base"))).not.toContain("$(");
    // Only the machine has the skill, outside the checkout, so the built-in one stands in.
    expect(prompt).toContain('The review skill "review-loop" is the machine\'s own');
    expect(prompt).toContain("# Local review");
    expect(prompt).toContain("#7 Add exports [Review]");
  });

  it("puts the board's review skill's text in the prompt", () => {
    const prompt = headlessPrompt({
      taskNumber: 7,
      round: 1,
      taskText: "#7",
      skill: { source: "board", name: "strict", body: "Look for off-by-one errors first." },
      baseRef: null,
    });
    expect(prompt).toContain('follow the skill "strict" below');
    expect(prompt).toContain("Look for off-by-one errors first.");
    expect(prompt).not.toContain("# Local review");
  });

  it("reviews on Codex, read-only and isolated, with the findings schema in strict form", async () => {
    const jobs: AgentJob[] = [];
    let schema: unknown = null;
    const review = createHeadlessReviewer(async (job) => {
      jobs.push(job);
      schema = JSON.parse(readFileSync(job.args[job.args.indexOf("--output-schema") + 1]!, "utf8"));
      return codexAnswer(
        JSON.stringify({
          summary: "One bug",
          findings: [{ severity: "major", title: "Off by one", file: "a.ts", line: 3, body: null, suggestion: null }],
        }),
      );
    });
    const out = await review({
      provider: "codex",
      cli: "/opt/codex",
      cwd: "/w",
      prompt: "p",
      model: "gpt-5.5",
      effort: "high",
    });
    expect(out).toEqual({
      summary: "One bug",
      findings: [{ severity: "major", title: "Off by one", file: "a.ts", line: 3 }],
      costUsd: null,
      usage: [],
    });
    const job = jobs[0]!;
    expect(job).toMatchObject({ cli: "/opt/codex", command: "codex", label: "Codex", cwd: "/w" });
    expect(job.args).toEqual(
      expect.arrayContaining(["--sandbox", "read-only", "--ignore-user-config", "--ignore-rules", "--ephemeral"]),
    );
    expect(job.args).toEqual(expect.arrayContaining(["--model", "gpt-5.5", "-c", "model_reasoning_effort=high"]));
    expect(schema).toMatchObject({ additionalProperties: false, required: ["summary", "findings"] });
  });

  it("names the provider when its review fails or doesn't fit the schema", async () => {
    const failing = createHeadlessReviewer(async () =>
      JSON.stringify({ type: "turn.failed", error: { message: "rate limited" } }),
    );
    const job = { provider: "codex", cli: null, cwd: "/w", prompt: "p", model: null } as const;
    await expect(failing(job)).rejects.toThrow("Codex's review failed: rate limited");
    const odd = createHeadlessReviewer(async () => codexAnswer(JSON.stringify({ summary: 3 })));
    await expect(odd(job)).rejects.toThrow("Codex's result didn't match the expected shape");
  });

  it("keeps Claude Code's own reviewer argv, with the checkout's git history served as tools", async () => {
    const jobs: AgentJob[] = [];
    const scopes: RunToolScope[] = [];
    const review = claudeReviewer((job) => {
      jobs.push(job);
      return JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        structured_output: { summary: "ok", findings: [] },
      });
    }, scopes);
    await review({ cli: null, cwd: "/w", prompt: "p", model: "sonnet" });
    const { args } = jobs[0]!;
    const configPath = args[args.indexOf("--mcp-config") + 1]!;
    expect(args).toEqual(headlessArgs("sonnet", null, [], { url: "", configPath, workspace: true }));
    expect(scopes).toEqual([{ workspace: { root: "/w", readDirs: [], outerRepo: true } }]);
  });

  it("parses structured findings and surfaces failures", async () => {
    const job = { cli: null, cwd: "/w", prompt: "p", model: null } as const;
    const ok = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      total_cost_usd: 0.42,
      structured_output: { summary: "One bug", findings: [{ severity: "major", title: "Off by one", line: 3 }] },
    });
    expect(await claudeReviewer(() => `warning: something\n${ok}\n`)(job)).toEqual({
      summary: "One bug",
      findings: [{ severity: "major", title: "Off by one", line: 3 }],
      costUsd: 0.42,
      usage: [],
    });
    const budget = JSON.stringify({ type: "result", subtype: "error_max_budget_usd", is_error: true });
    await expect(claudeReviewer(() => budget)(job)).rejects.toThrow("error max budget usd");
    const missing = JSON.stringify({ type: "result", subtype: "success", is_error: false });
    await expect(claudeReviewer(() => missing)(job)).rejects.toThrow(
      "Claude Code's review failed: no review result returned",
    );
    await expect(claudeReviewer(() => "")(job)).rejects.toThrow("no JSON result");
  });
});
