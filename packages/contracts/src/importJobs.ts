import { z } from "zod";
import { AgentHarness } from "./providers/agentSessions.ts";
import { defineMachineOperation } from "./fleet/machineOperations.ts";
import { CliEffort } from "./providers/modelTiers.ts";
import { TICKET_IMPORT_TOOLS_MAX, TICKET_SYSTEM_NAME_MAX } from "./ticketSystems.ts";
import { CustomToolRule } from "./toolRules.ts";
import { ModelTokenUsage } from "./usage.ts";

// Imports on a machine (docs/features/issue-import.md#on-a-machine): Cortex reads a GitHub issue itself, but turning
// text into a task needs an agent, and a ticket is read through the user's own MCP servers, which only their machines
// have. Cortex writes the prompt and picks the provider, model and budget; the machine runs its own CLI, locked down,
// and answers what the agent returned with what it used.

/** How long a ticket import may run there: the agent's four minutes, listing the MCP servers first, and starting. */
const IMPORT_TICKET_TIMEOUT_MS = 6 * 60_000;
/** How long a summary may run there: the agent's two minutes, and starting. */
const IMPORT_SUMMARISE_TIMEOUT_MS = 3 * 60_000;

const importRun = {
  provider: AgentHarness,
  /** As `--model` takes it; null keeps the CLI's default. */
  model: z.string().nullable(),
  effort: CliEffort.nullable(),
  budgetUsd: z.number().positive(),
  /** The whole prompt, written on Cortex: what came from the issue is fenced in it as data. */
  prompt: z.string().min(1),
};

/**
 * `import.ticket`: an agent reads a ticket through the machine's own MCP servers, allowed only the ticket system's
 * import tools and denied the write-looking tools of every server there. The machine refuses one whose tools name a
 * server its CLI doesn't have.
 */
export const IMPORT_TICKET_OPERATION = defineMachineOperation({
  id: "import.ticket",
  scopes: ["machine"],
  args: z.object({
    ...importRun,
    system: z.object({
      name: z.string().min(1).max(TICKET_SYSTEM_NAME_MAX),
      importTools: z.array(CustomToolRule).min(1).max(TICKET_IMPORT_TOOLS_MAX),
    }),
  }),
  timeoutMs: IMPORT_TICKET_TIMEOUT_MS,
  // Sent under the task's id: one sent again after a restart joins the run still going, and a retry runs afresh.
  joinsRunningOnly: true,
});

/** `import.summarise`: an agent with no tools at all turns a GitHub issue or milestone Cortex read into a task. */
export const IMPORT_SUMMARISE_OPERATION = defineMachineOperation({
  id: "import.summarise",
  scopes: ["machine"],
  args: z.object(importRun),
  timeoutMs: IMPORT_SUMMARISE_TIMEOUT_MS,
  joinsRunningOnly: true,
});

/** The job id of a task's import on a machine: the same for every send, so one sent again joins it while it runs. */
export const importJobId = (taskId: string): string => `import-${taskId}`;

/** What the import agent answers (the CLI holds it to IMPORT_OUTPUT_SCHEMA); Cortex reads it into the task. */
export const ImportAnswer = z.object({
  found: z.boolean(),
  reason: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  labels: z.array(z.string()).optional(),
  isEpic: z.boolean().optional(),
  children: z.array(z.string()).optional(),
  childTotal: z.number().int().nonnegative().optional(),
});
export type ImportAnswer = z.infer<typeof ImportAnswer>;

/** Both operations' result: the answer as the agent gave it, even one that couldn't read the issue, and what it used. */
export const MachineImport = z.object({
  answer: ImportAnswer,
  usage: z.array(ModelTokenUsage).default([]),
  /** Null when the CLI reports none. */
  costUsd: z.number().nullable(),
});
export type MachineImport = z.infer<typeof MachineImport>;
