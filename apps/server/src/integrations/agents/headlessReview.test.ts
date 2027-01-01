import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgentJob } from "./headlessAgent.ts";
import { createHeadlessReviewer, headlessArgs } from "./headlessReview.ts";

const codexAnswer = (text: string) =>
  [
    JSON.stringify({ type: "thread.started", thread_id: "0199a213-81c0-7800-8aa1-bbab2a035a53" }),
    JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text } }),
    JSON.stringify({ type: "turn.completed" }),
  ].join("\n");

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

  it("may read the folders it is given, and none otherwise", () => {
    const args = headlessArgs(null, null, ["/data/attachments/t1"]);
    expect(args.slice(args.indexOf("--add-dir"), args.indexOf("--add-dir") + 2)).toEqual([
      "--add-dir",
      "/data/attachments/t1",
    ]);
    expect(headlessArgs()).not.toContain("--add-dir");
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
});
