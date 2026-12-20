import type { RunModelUsage } from "../usage/runUsage.ts";
import type { z } from "zod";
import type { AgentArgsInput, HeadlessDriver, RunAgent } from "./headlessAgent.ts";
import { asHeadlessExecutor, type HeadlessExecutor } from "./headlessExecutor.ts";

// One run on a headless driver that answers in a schema: the board reviewer, Ask and issue import, on whichever
// provider their operation resolved to (docs/features/sail.md#headless-drivers).

export interface StructuredRun<T> {
  driver: HeadlessDriver;
  /** The provider's CLI path from Settings → Agents → Providers; null looks it up on PATH. */
  cli: string | null;
  cwd: string;
  /** Folders outside `cwd` the run may read (e.g. a task's screenshot folders). */
  readDirs?: readonly string[];
  prompt: string;
  timeoutMs: number;
  /** The run's arguments; its `outputSchema` is what the answer must match. */
  input: AgentArgsInput & { outputSchema: object };
  /** Checks the structured output the CLI returned. */
  schema: z.ZodType<T>;
  /** What the run does, for errors: "review", "import". */
  what: string;
  env?: Record<string, string>;
  signal?: AbortSignal;
  /** Awaited right before the agent's process starts (`HeadlessRunJob.beforeStart`). */
  beforeStart?: () => Promise<void>;
  /** Optional argv override for a caller that keeps a tighter or specialised flag list on an argv driver. */
  args?: (input: AgentArgsInput, readDirs: readonly string[]) => string[];
  executor?: HeadlessExecutor;
  runAgent?: RunAgent;
}

export interface StructuredOutcome<T> {
  output: T;
  /** Null when the CLI reports none (every CLI but Claude Code's). */
  costUsd: number | null;
  /** Tokens by model, as the run's output reports them. */
  usage: RunModelUsage[];
}

/** Runs it and returns its checked output. Throws with the CLI's own message, under its name, when it has none. */
export async function runStructured<T>(job: StructuredRun<T>): Promise<StructuredOutcome<T>> {
  const { driver } = job;
  const executor = job.executor ?? asHeadlessExecutor(job.runAgent);
  const outcome = await executor.run(driver, {
    cli: job.cli,
    cwd: job.cwd,
    ...(job.readDirs?.length ? { readDirs: job.readDirs } : {}),
    prompt: job.prompt,
    input: job.input,
    timeoutMs: job.timeoutMs,
    ...(job.env ? { env: job.env } : {}),
    ...(job.signal ? { signal: job.signal } : {}),
    ...(job.beforeStart ? { beforeStart: job.beforeStart } : {}),
    ...(job.args ? { args: job.args } : {}),
  });
  if (!outcome.ok) {
    // Claude Code's parser names a missing structured result generically ("no agent result returned"); restore the
    // caller's own label ("review", "import") so the message stays specific.
    const reason =
      outcome.error === "no agent result returned"
        ? `no ${job.what} result returned`
        : (outcome.error ?? "unknown error");
    throw new Error(`${driver.label}'s ${job.what} failed: ${reason}`);
  }
  const output = job.schema.safeParse(outcome.output);
  if (!output.success) throw new Error(`${driver.label}'s result didn't match the expected shape`);
  return { output: output.data, costUsd: outcome.costUsd, usage: outcome.usage };
}
