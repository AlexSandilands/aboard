import { z } from "zod";
import { command } from "./define.ts";

/** The most lines of the log Cortex keeps to show, and so the most `logs` gives. */
export const LOG_LINES_KEPT = 2000;

const updateVersion = z.string().max(100).optional();
const updateInsiders = z.boolean().optional().describe("Take an Insiders release when that is newer.");

export const SERVER_COMMANDS = [
  command({
    name: "cortex version",
    group: "cortex",
    summary: "Show Cortex's version, whether a newer one is out, and how to get it",
    keywords: ["release", "update"],
    input: { insiders: z.boolean().optional().describe("Count Insiders releases too.") },
    mcp: {
      name: "cortex_version",
      title: "Cortex's version",
      description: () =>
        "The version of Cortex, the board's server, whether a newer one is out, and how far an update is.",
      agents: false,
      apps: true,
    },
  }),
  command({
    name: "cortex update",
    group: "cortex",
    summary: "Update Cortex to a newer version, where it can do that itself",
    details:
      "Cortex downloads the release, waits for the work on its own computer to end, and restarts. If the new version doesn't start, the old one comes back. `cortex version` shows how far it is.",
    keywords: ["upgrade", "release"],
    input: {
      version: updateVersion.describe("The version, as `cortex version` names it. The newest on offer unless set."),
      insiders: updateInsiders,
    },
    positionals: ["version"],
    right: "agentAsks",
    changes: true,
    mcp: {
      name: "update_cortex",
      title: "Update Cortex",
      description: () =>
        "Update Cortex, the board's server, to a newer version. It downloads it, waits for the work on its own computer to end and restarts, so the board is away for about a minute. If the new version doesn't start, the old one comes back. cortex_version says whether there is one, and later how it went.",
      agents: false,
      apps: true,
      input: () => ({
        version: updateVersion.describe("The version, as cortex_version names it. The newest on offer unless set."),
        insiders: updateInsiders,
      }),
      askFirst: true,
    },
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
