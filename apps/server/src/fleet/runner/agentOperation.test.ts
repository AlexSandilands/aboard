import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MACHINE_IMAGE_PREFIX, type ReviewImage } from "@repo/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { AgentJob } from "../../integrations/agents/headlessAgent.ts";
import { createHeadlessExecutor } from "../../integrations/agents/headlessExecutor.ts";
import { createRunTokens } from "../../mcp/runTokens.ts";
import { runAgentOperation, type AgentOperationJob, type AgentRun } from "./agentOperation.ts";

// The machine's side of an operation that runs an agent for Cortex: the job's lockdown and schema reach the CLI, the
// answer is checked, what it used comes back, and the images' folder never outlives the run.

const temp = mkdtempSync(join(tmpdir(), "agent-operation-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const Answer = z.object({ verdict: z.string() });
const ANSWER_SCHEMA = {
  type: "object",
  properties: { verdict: { type: "string" } },
  required: ["verdict"],
} as const;

const cliResult = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "All good.",
    total_cost_usd: 0.02,
    structured_output: { verdict: "fine" },
    modelUsage: { "claude-haiku-5-5": { inputTokens: 900, outputTokens: 120 } },
    ...over,
  });

const IMAGE: ReviewImage = {
  id: "0b5c9a7e-1d2f-4e3a-8b6c-7d8e9f0a1b2c",
  filename: "../../menu.png",
  mime: "image/png",
  data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64"),
};

const job = (
  over: Partial<AgentOperationJob<z.infer<typeof Answer>>> = {},
): AgentOperationJob<z.infer<typeof Answer>> => ({
  cwd: temp,
  prompt: "Read the repository and answer.",
  provider: "claude-code",
  model: "haiku",
  effort: null,
  budgetUsd: 0.5,
  shape: "projectChecklist",
  timeoutMs: 60_000,
  what: "checklist",
  output: { jsonSchema: ANSWER_SCHEMA, schema: Answer },
  ...over,
});

/** An executor whose CLI answers `stdout`, keeping each job it was given and what it could read of its images. */
function fakeCli(stdout: string | (() => string)) {
  const jobs: AgentJob[] = [];
  const seen: Buffer[] = [];
  const tokens = createRunTokens();
  const executor = createHeadlessExecutor({
    // A checklist run has no shell on Claude Code: the board serves it the folder.
    runTools: {
      mint: (runId, scope, ttlMs) => ({
        url: "http://127.0.0.1:1/mcp/run",
        ...tokens.mint(runId, scope, ttlMs),
      }),
    },
    runAgent: (agentJob) => {
      jobs.push(agentJob);
      const dirs = agentJob.args.flatMap((arg, i) => (agentJob.args[i - 1] === "--add-dir" ? [arg] : []));
      for (const dir of dirs) {
        for (const file of readdirSync(dir)) {
          if (agentJob.prompt.includes(join(dir, file))) seen.push(readFileSync(join(dir, file)));
        }
      }
      return Promise.resolve(typeof stdout === "string" ? stdout : stdout());
    },
  });
  return { executor, jobs, seen };
}

const deps = (agent: Parameters<typeof runAgentOperation>[0]["agent"]) => ({
  agent,
  cliFor: () => null,
  tempDir: () => temp,
});

describe("runAgentOperation on the headless executor", () => {
  it("runs the provider's CLI in the job's folder under its shape, and returns the checked answer and its usage", async () => {
    const cli = fakeCli(cliResult());
    const result = await runAgentOperation(deps(cli.executor), job());
    expect(result).toEqual({
      output: { verdict: "fine" },
      costUsd: 0.02,
      usage: [{ model: "claude-haiku-5-5", tokens: expect.objectContaining({ input: 900, output: 120 }) }],
    });
    const [ran] = cli.jobs;
    expect(ran).toMatchObject({ cwd: temp, prompt: "Read the repository and answer.", timeoutMs: 60_000 });
    expect(ran!.args).toEqual(expect.arrayContaining(["--json-schema", JSON.stringify(ANSWER_SCHEMA)]));
    expect(ran!.args).toEqual(expect.arrayContaining(["--model", "haiku", "--max-budget-usd", "0.5"]));
    expect(ran!.args).toContain("--no-session-persistence");
    // Untrusted: no shell, and the folder's git history from the board.
    expect(ran!.args[ran!.args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
    expect(ran!.args[ran!.args.indexOf("--append-system-prompt") + 1]).toContain("git_diff");
  });

  it("uses the machine's own path to the CLI when one is set", async () => {
    const cli = fakeCli(cliResult());
    await runAgentOperation({ ...deps(cli.executor), cliFor: () => "/opt/claude/bin/claude" }, job());
    expect(cli.jobs[0]!.cli).toBe("/opt/claude/bin/claude");
  });

  it("writes the images to a folder the agent may read, names each in the prompt by its path, and removes it after", async () => {
    const cli = fakeCli(cliResult());
    await runAgentOperation(
      deps(cli.executor),
      job({ prompt: `Look at ${MACHINE_IMAGE_PREFIX}${IMAGE.id}.`, images: [IMAGE] }),
    );
    expect(cli.seen).toEqual([Buffer.from(IMAGE.data, "base64")]);
    const [ran] = cli.jobs;
    const dir = ran!.args[ran!.args.indexOf("--add-dir") + 1]!;
    // By its id, never the name it was pasted with.
    expect(ran!.prompt).toBe(`Look at ${join(dir, `${IMAGE.id}.png`)}.`);
    expect(existsSync(dir)).toBe(false);
  });

  it("removes the images' folder when the run fails too", async () => {
    const cli = fakeCli(cliResult({ is_error: true, subtype: "error_max_budget_usd", structured_output: undefined }));
    await expect(runAgentOperation(deps(cli.executor), job({ images: [IMAGE] }))).rejects.toThrow(
      /^Claude Code's checklist failed: /,
    );
    const ran = cli.jobs[0]!;
    expect(existsSync(ran.args[ran.args.indexOf("--add-dir") + 1]!)).toBe(false);
  });

  it("names the run when the CLI returned no answer, and refuses one of the wrong shape", async () => {
    const none = fakeCli(cliResult({ structured_output: undefined, result: undefined }));
    await expect(runAgentOperation(deps(none.executor), job())).rejects.toThrow(
      "Claude Code's checklist failed: no checklist result returned",
    );
    const wrong = fakeCli(cliResult({ structured_output: { verdict: 3 } }));
    await expect(runAgentOperation(deps(wrong.executor), job())).rejects.toThrow(
      "Claude Code's checklist didn't match the expected shape",
    );
  });

  it("answers with the agent's final message when the job asks for no schema", async () => {
    const cli = fakeCli(cliResult({ structured_output: undefined }));
    const result = await runAgentOperation(deps(cli.executor), job({ output: undefined }));
    expect(result.output).toBe("All good.");
    expect(cli.jobs[0]!.args).not.toContain("--json-schema");
  });

  it("hands a ticket's tools and the denied ones to the CLI", async () => {
    const cli = fakeCli(cliResult());
    await runAgentOperation(
      deps(cli.executor),
      job({ shape: "ticketImport", tools: ["mcp__jira__getIssue"], deniedTools: ["mcp__jira__createIssue"] }),
    );
    const args = cli.jobs[0]!.args.join(" ");
    expect(args).toContain("mcp__jira__getIssue");
    expect(args).toContain("mcp__jira__createIssue");
  });
});

describe("runAgentOperation with a runner of the caller's own", () => {
  it("hands it the job with this machine's CLI and the images' folder, and checks its answer against the schema", async () => {
    const runs: AgentRun[] = [];
    const result = await runAgentOperation(
      {
        agent: (run) => {
          runs.push(run);
          return Promise.resolve({ output: { verdict: "fine", extra: true }, usage: [], costUsd: null });
        },
        cliFor: (provider) => `/bin/${provider}`,
        tempDir: () => temp,
      },
      job({ provider: "codex", addDirs: ["/screens"], images: [IMAGE] }),
    );
    expect(result).toEqual({ output: { verdict: "fine" }, usage: [], costUsd: null });
    expect(runs[0]).toMatchObject({ cli: "/bin/codex", cwd: temp, shape: "projectChecklist" });
    expect(runs[0]!.addDirs).toEqual(["/screens", expect.stringContaining(join(temp, "checklist-images-"))]);
    expect(existsSync(runs[0]!.addDirs[1]!)).toBe(false);
  });

  it("refuses an answer of the wrong shape", async () => {
    await expect(
      runAgentOperation(
        { agent: () => Promise.resolve({ output: { nope: 1 }, usage: [], costUsd: null }), cliFor: () => null },
        job(),
      ),
    ).rejects.toThrow("The checklist didn't match the expected shape");
  });
});
