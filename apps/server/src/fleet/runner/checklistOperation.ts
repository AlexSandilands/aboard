import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PROJECT_CHECKS_MAX,
  PROJECT_CHECKLIST_OPERATION,
  readVerifyFile,
  SuggestedVerify,
  verifyFilePath,
  type AgentHarness,
  type ChecklistProposal,
  type FoundVerifyFile,
} from "@repo/contracts";
import { z } from "zod";
import type { HeadlessExecutor } from "../../integrations/agents/headlessExecutor.ts";
import { stackFingerprint } from "../../integrations/git/stackFingerprint.ts";
import { runAgentOperation, type AgentRunner } from "./agentOperation.ts";
import { defineOperation, type MachineOperation } from "./operations.ts";

// A project's checklist proposal on this machine (docs/features/fleet.md#a-projects-checklist): Cortex writes the
// prompt and picks the model; an agent reads this machine's checkout of the project, read-only and under the untrusted
// lockdown (a repository's files are text anyone with commit access wrote), and its rows go back unjudged with the
// stack it read. Cortex holds each row to the rules for a check. The agent may also suggest a verify step, which only
// ever reaches the user as a file to commit; when the repository has one, the machine reports that file instead.

/** How long the agent may read; the operation's own timeout leaves room to start it. */
const CHECKLIST_TIMEOUT_MS = 4 * 60_000;
/** The largest verify file read: it is a command line and a number. */
export const VERIFY_FILE_MAX_BYTES = 16_000;

const nullableString = (description: string) => ({ type: ["string", "null"], description });

/** What the run's answer must match (`--json-schema`, Codex's strict `--output-schema`). */
export const CHECKLIST_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    checks: {
      type: "array",
      maxItems: PROJECT_CHECKS_MAX,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          label: { type: "string", description: 'What it checks, in a few words: "pnpm 11", "Node 24 or later".' },
          program: { type: "string", description: "The bare name of a program on PATH: node, pnpm, cargo." },
          args: { type: "array", items: { type: "string" }, description: 'Usually ["--version"].' },
          exitCode: { type: "integer", description: "The exit code it must end with; usually 0." },
          minVersion: nullableString('The lowest version the repository needs ("24", "11.2"), else null.'),
          stdoutMatches: nullableString(
            "A regular expression its output must match, only when minVersion can't say it.",
          ),
          fix: nullableString("One line the user can copy to install or update it, or null."),
        },
        required: ["label", "program", "args", "exitCode", "minVersion", "stdoutMatches", "fix"],
      },
    },
    // Optional: left out (null in Codex's strict form) when the repository has a verify file or no clear command.
    verify: {
      type: "object",
      additionalProperties: false,
      properties: {
        command: {
          type: "array",
          items: { type: "string" },
          description:
            "The program, then its arguments, run in the repository root with no shell, in a fresh checkout with " +
            'nothing installed, so it must install dependencies first: ["sh", "scripts/ci.sh"].',
        },
        timeoutMinutes: { type: "integer", description: "How long it may take, 1 to 60 minutes; 20 if unsure." },
        why: { type: "string", description: "Where it comes from and how it installs what it needs, in a sentence." },
      },
      required: ["command", "timeoutMinutes", "why"],
    },
  },
  required: ["checks"],
} as const;

/** The answer as the agent's CLI returned it; each part is read further once it is here. */
const AgentAnswer = z.object({ checks: z.array(z.unknown()), verify: z.unknown().optional() });

/** The repository's verify file in `folder`: its step or why it isn't one; null when there is no file. */
export function readRepoVerifyFile(folder: string): FoundVerifyFile | null {
  const path = verifyFilePath();
  const parts = path.split("/");
  const file = join(folder, ...parts);
  let size: number;
  try {
    // Never through a link: one could point anywhere on the machine, and what was read there goes to Cortex.
    for (let i = 1; i <= parts.length; i += 1) {
      if (lstatSync(join(folder, ...parts.slice(0, i))).isSymbolicLink()) {
        return { path, step: null, error: `${path} is a symbolic link; commit the file itself` };
      }
    }
    const stat = lstatSync(file);
    if (!stat.isFile()) return null;
    size = stat.size;
  } catch {
    return null;
  }
  if (size > VERIFY_FILE_MAX_BYTES) {
    return { path, step: null, error: `${path} is over ${VERIFY_FILE_MAX_BYTES / 1000} KB` };
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const why = (error as NodeJS.ErrnoException).code ?? "an error";
    return { path, step: null, error: `${path} couldn't be read (${why})` };
  }
  const read = readVerifyFile(text);
  return read.ok ? { path, step: read.step, error: null } : { path, step: null, error: read.error };
}

export function projectChecklistOperation(deps: {
  /** The headless executor every agent run goes through, or a runner of the caller's own (tests). */
  agent: HeadlessExecutor | AgentRunner;
  /** This machine's own path to the provider's CLI, if one is set. */
  cliFor: (provider: AgentHarness) => string | null;
}): MachineOperation<typeof PROJECT_CHECKLIST_OPERATION.args> {
  return defineOperation({
    spec: PROJECT_CHECKLIST_OPERATION,
    agent: true,
    async run({ args, cwd, signal }): Promise<ChecklistProposal> {
      // Taken before the run, so a change made while it reads counts as a change after.
      const fingerprint = stackFingerprint(cwd);
      const verifyFile = readRepoVerifyFile(cwd);
      const { output, usage, costUsd } = await runAgentOperation(
        { agent: deps.agent, cliFor: deps.cliFor },
        {
          cwd,
          prompt: args.prompt,
          provider: args.provider,
          model: args.model,
          effort: args.effort,
          budgetUsd: args.budgetUsd,
          shape: "projectChecklist",
          timeoutMs: CHECKLIST_TIMEOUT_MS,
          what: "checklist",
          output: { jsonSchema: CHECKLIST_OUTPUT_SCHEMA, schema: AgentAnswer },
          signal,
        },
      );
      // The repository's own file wins: a suggestion is only for one that has none. One that breaks the rules for a
      // verify step is dropped, as a check that breaks the rules for a check is.
      const suggested = verifyFile ? null : SuggestedVerify.safeParse(output.verify);
      return {
        checks: output.checks,
        fingerprint,
        usage,
        costUsd,
        suggestedVerify: suggested?.success ? suggested.data : null,
        verifyFile,
      };
    },
  });
}
