import { z } from "zod";
import { command } from "./define.ts";

/** The most lines of the log Cortex keeps to show, and so the most `logs` gives. */
export const LOG_LINES_KEPT = 2000;

export const SERVER_COMMANDS = [
  command({
    name: "sail status",
    group: "sail",
    summary: "Show whether Sail is paused, its limits, and what it is running",
    keywords: ["automation", "runs", "agents"],
  }),
  command({
    name: "sail pause",
    group: "sail",
    summary: "Pause Sail: it starts nothing new on any board",
    details: "What is running finishes. Anybody may pause it, so that whoever sees it go wrong can stop it.",
    keywords: ["stop", "halt"],
    changes: true,
  }),
  command({
    name: "sail resume",
    group: "sail",
    summary: "Let Sail start work again",
    keywords: ["unpause", "start"],
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "sail limits",
    group: "sail",
    summary: "Set how many agents may run at once, on every machine or on one",
    details: "`sail status` shows the limits as they are.",
    keywords: ["concurrency", "capacity", "max"],
    examples: [
      { run: "sail limits 4", does: "Four at once on each machine that has no limit of its own" },
      { run: "sail limits 2 --machine engine", does: "Two at once on engine" },
      { run: "sail limits default --machine engine", does: "Engine follows the others again" },
    ],
    input: {
      max: z
        .string()
        .regex(/^(?:\d{1,3}|default)$/, "A number, or `default` with --machine")
        .describe("The number of agents at once, or `default` for a machine to follow the others again."),
      machine: z.string().trim().min(1).max(100).optional().describe("Only this machine, by its name or id."),
    },
    positionals: ["max"],
    flags: { machine: { short: "m", value: "name" } },
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "cortex version",
    group: "cortex",
    summary: "Show Cortex's version, whether a newer one is out, and how to get it",
    keywords: ["release", "update"],
    input: { insiders: z.boolean().optional().describe("Count Insiders releases too.") },
  }),
  command({
    name: "cortex update",
    group: "cortex",
    summary: "Update Cortex to a newer version, where it can do that itself",
    details:
      "Cortex downloads the release, waits for the work on its own computer to end, and restarts. If the new version doesn't start, the old one comes back. `cortex version` shows how far it is.",
    keywords: ["upgrade", "release"],
    input: {
      version: z
        .string()
        .max(100)
        .optional()
        .describe("The version, as `cortex version` names it. The newest on offer unless set."),
      insiders: z.boolean().optional().describe("Take an Insiders release when that is newer."),
    },
    positionals: ["version"],
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "logs",
    group: "cortex",
    summary: "Show the latest lines of Cortex's log",
    details: `Cortex keeps the last ${LOG_LINES_KEPT} lines since it started, with keys and tokens masked.`,
    keywords: ["errors", "debug"],
    examples: [{ run: "logs --search backup -n 50", does: "The last 50 lines that say backup" }],
    input: {
      lines: z.number().int().min(1).max(LOG_LINES_KEPT).optional().describe("How many lines (default 100)."),
      search: z.string().min(1).max(200).optional().describe("Only lines with this text, in any case."),
    },
    flags: { lines: { short: "n", value: "count" }, search: { short: "s", value: "text" } },
  }),
] as const;
