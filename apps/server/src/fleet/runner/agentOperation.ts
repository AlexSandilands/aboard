import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attachmentExtension,
  MACHINE_IMAGE_PREFIX,
  requestLockdown,
  type AgentHarness,
  type CliEffort,
  type RequestShapeId,
  type ReviewImage,
} from "@repo/contracts";
import type { z } from "zod";
import { resolveExecutable } from "../../integrations/agents/claudeCli.ts";
import type { AgentArgsInput } from "../../integrations/agents/headlessAgent.ts";
import type { HeadlessExecutor, HeadlessRunJob } from "../../integrations/agents/headlessExecutor.ts";
import type { RunModelUsage } from "../../integrations/usage/runUsage.ts";

// An operation that runs an agent on this machine for Cortex (docs/features/fleet.md#jobs-without-a-task): Cortex
// writes the prompt and picks the provider and model; the machine runs its own headless CLI in the operation's
// folder, under the request shape's lockdown, and answers with what the agent returned and what it used. The board
// reviewer's round is one; a project's checklist proposal, a ticket import and its summary build on it too.

export interface AgentOperationJob<T = unknown> {
  /** Where the agent works: the operation's folder (the checkout, a worktree), or one the operation made. */
  cwd: string;
  /** As Cortex wrote it. An image is named in it as `MACHINE_IMAGE_PREFIX<id>`, which becomes its path here. */
  prompt: string;
  provider: AgentHarness;
  /** As `--model` takes it; null keeps the CLI's default. */
  model: string | null;
  /** As `--effort` takes it; absent or null keeps the CLI's default. */
  effort?: CliEffort | null;
  /** A small fixed limit, where the operation has one (a checklist's draft). */
  budgetUsd?: number;
  /** The request shape whose access and lockdown the run takes (`requestLockdown`), as Cortex resolved its provider. */
  shape: RequestShapeId;
  timeoutMs: number;
  /** What the run does, for its errors: "review", "checklist", "import". */
  what: string;
  /**
   * The answer's JSON schema, which the CLI holds the agent to, and its zod schema, which checks it here. Without one
   * the answer is the agent's final message.
   */
  output?: { jsonSchema: object; schema: z.ZodType<T> };
  /** Images Cortex sent with the job: written to a folder of the run's own, which the agent may read. */
  images?: readonly ReviewImage[];
  /** Other folders outside `cwd` the agent may read. */
  addDirs?: readonly string[];
  /** Allowed on top of the shape's own tools: a ticket system's import tools. */
  tools?: readonly string[];
  /** Denied whatever else allows them: the write-looking tools of the user's MCP servers. */
  deniedTools?: readonly string[];
  /** The user's MCP servers that `tools` doesn't name, for a CLI that switches them off one by one (Codex). */
  otherMcpServers?: readonly string[];
  /** Added to the CLI's environment. */
  env?: Record<string, string>;
  /** An argv of the caller's own for an argv driver (Claude Code's importArgs). */
  args?: HeadlessRunJob["args"];
  /** That argv takes no run tools (HeadlessRunJob). */
  noFolderTools?: boolean;
  /** The operation's signal: a cancel or timeout ends the agent and what it started. */
  signal?: AbortSignal;
}

export interface AgentOperationResult<T = unknown> {
  output: T;
  /** Tokens by model, as the run's own output reports them: it keeps no session to read them from later. */
  usage: RunModelUsage[];
  /** Null when the CLI reports none (every CLI but Claude Code's). */
  costUsd: number | null;
}

/** The job as the agent gets it: its images written out and named by their paths, and this machine's CLI. */
export type AgentRun<T = unknown> = Omit<AgentOperationJob<T>, "images" | "addDirs"> & {
  /** This machine's own path to the provider's CLI; null looks it up on PATH. */
  cli: string | null;
  /** `addDirs`, then the images' folder. */
  addDirs: string[];
};

/** Runs one agent: what stands in for the executor where a caller keeps a runner of its own, or a test the CLI. */
export type AgentRunner = (run: AgentRun) => Promise<AgentOperationResult>;

export interface AgentOperationDeps {
  /** The headless executor every agent run goes through, or a runner of the caller's own. */
  agent: HeadlessExecutor | AgentRunner;
  /** This machine's own path to the provider's CLI, if one is set. */
  cliFor: (provider: AgentHarness) => string | null;
  /** Where the images' folder is made; the system's temp folder by default. */
  tempDir?: () => string;
}

/**
 * Writes the images to a new folder and names each in the prompt by its path there. By its id, never the name it was
 * pasted with: the id is checked, the name could be anything.
 */
function stageImages(
  prompt: string,
  images: readonly ReviewImage[],
  tempDir: string,
  what: string,
): { prompt: string; dir: string | null } {
  if (images.length === 0) return { prompt, dir: null };
  const dir = mkdtempSync(join(tempDir, `${what}-images-`));
  const paths = new Map<string, string>();
  for (const image of images) {
    const path = join(dir, `${image.id}.${attachmentExtension(image.mime) ?? "img"}`);
    writeFileSync(path, Buffer.from(image.data, "base64"));
    paths.set(image.id, path);
  }
  const pattern = new RegExp(`${MACHINE_IMAGE_PREFIX}([0-9a-zA-Z-]{8,64})`, "g");
  return { prompt: prompt.replace(pattern, (whole, id: string) => paths.get(id) ?? whole), dir };
}

/** The run on the executor: the provider's driver under the shape's lockdown, keeping no session. */
async function runOnExecutor(executor: HeadlessExecutor, run: AgentRun): Promise<AgentOperationResult> {
  const driver = executor.driverFor(run.provider);
  // A fake runner (tests) or a conversation driver stands in for the CLI, so only a real argv run needs it to exist.
  if (executor.realProcess && !driver.run && !resolveExecutable(run.cli ?? driver.command)) {
    throw new Error(
      run.cli
        ? `The ${driver.label} CLI wasn't found at ${run.cli}`
        : `The ${driver.label} CLI (${driver.command}) wasn't found on this machine's PATH`,
    );
  }
  const input: AgentArgsInput = {
    ...requestLockdown(run.shape),
    ephemeral: true,
    ...(run.budgetUsd === undefined ? {} : { budgetUsd: run.budgetUsd }),
    sessionId: "",
    model: run.model,
    effort: run.effort ?? null,
    defaultBranch: null,
    outputSchema: run.output?.jsonSchema ?? null,
    ...(run.tools ? { tools: run.tools } : {}),
    ...(run.deniedTools ? { deniedTools: run.deniedTools } : {}),
    ...(run.otherMcpServers ? { otherMcpServers: run.otherMcpServers } : {}),
  };
  const outcome = await executor.run(driver, {
    cli: run.cli,
    cwd: run.cwd,
    ...(run.addDirs.length ? { readDirs: run.addDirs } : {}),
    prompt: run.prompt,
    input,
    timeoutMs: run.timeoutMs,
    ...(run.env ? { env: run.env } : {}),
    ...(run.signal ? { signal: run.signal } : {}),
    ...(run.args ? { args: run.args } : {}),
    ...(run.noFolderTools ? { noFolderTools: true } : {}),
  });
  if (!outcome.ok) {
    // Claude Code's parser names a missing structured result generically; the run's own word says which.
    const reason =
      outcome.error === "no agent result returned"
        ? `no ${run.what} result returned`
        : (outcome.error ?? "unknown error");
    throw new Error(`${driver.label}'s ${run.what} failed: ${reason}`);
  }
  if (!run.output) return { output: outcome.result ?? "", usage: outcome.usage, costUsd: outcome.costUsd };
  const parsed = run.output.schema.safeParse(outcome.output);
  if (!parsed.success) throw new Error(`${driver.label}'s ${run.what} didn't match the expected shape`);
  return { output: parsed.data, usage: outcome.usage, costUsd: outcome.costUsd };
}

/**
 * Runs the job's agent on this machine and returns what it answered, checked against the job's schema, with what it
 * used. The images' folder is removed once the run has ended, however it ended.
 */
export async function runAgentOperation<T = string>(
  deps: AgentOperationDeps,
  job: AgentOperationJob<T>,
): Promise<AgentOperationResult<T>> {
  const { images = [], addDirs = [], ...rest } = job;
  const staged = stageImages(job.prompt, images, (deps.tempDir ?? tmpdir)(), job.what);
  try {
    const run: AgentRun<T> = {
      ...rest,
      prompt: staged.prompt,
      cli: deps.cliFor(job.provider),
      addDirs: [...addDirs, ...(staged.dir ? [staged.dir] : [])],
    };
    if (typeof deps.agent !== "function") return (await runOnExecutor(deps.agent, run)) as AgentOperationResult<T>;
    const outcome = await deps.agent(run);
    // A runner of the caller's own is held to the same schema as the executor's run.
    if (!job.output) return outcome as AgentOperationResult<T>;
    const parsed = job.output.schema.safeParse(outcome.output);
    if (!parsed.success) throw new Error(`The ${job.what} didn't match the expected shape`);
    return { ...outcome, output: parsed.data };
  } finally {
    if (staged.dir) rmSync(staged.dir, { recursive: true, force: true });
  }
}
