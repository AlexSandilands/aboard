import { z } from "zod";
import { MachineName } from "../backup.ts";
import { LOG_LINES_KEPT } from "../fleet/fleet.ts";
import { TimeZone } from "../timeZone.ts";
import { command } from "./define.ts";
import { machineRefField } from "./fields.ts";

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
    name: "cortex name",
    group: "cortex",
    summary: "Give Cortex another name, as machines and their agents see it",
    details: "A board other than the first is called after it. The addresses stay as they are.",
    keywords: ["rename", "server"],
    examples: [{ run: "cortex name --reset", does: "Back to the name it has by itself" }],
    input: {
      name: MachineName.optional().describe("Its new name: letters, digits, '.', '_' or '-'."),
      reset: z.boolean().optional().describe("Go back to the name it has by itself."),
    },
    positionals: ["name"],
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "cortex time-zone",
    group: "cortex",
    summary: "Set the time zone Cortex's clock runs in",
    details: "Schedules, recurring tasks and where a day starts go by it.",
    keywords: ["clock", "timezone", "schedule"],
    examples: [{ run: "cortex time-zone Europe/London", does: "Schedules go by London's clock" }],
    input: { zone: TimeZone.describe("The zone's name, like Europe/London.") },
    positionals: ["zone"],
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "logs",
    group: "cortex",
    summary: "Show the latest lines of Cortex's log, or of a machine's",
    details: `Cortex, and the runner on each machine, keep the last ${LOG_LINES_KEPT} lines since they started, with keys and tokens masked. A machine's are read over its connection, so it has to be online.`,
    keywords: ["errors", "debug"],
    examples: [
      { run: "logs --search backup -n 50", does: "The last 50 lines that say backup" },
      { run: "logs --machine engine", does: "What the runner on engine wrote" },
    ],
    input: {
      machine: machineRefField
        .optional()
        .describe("The machine whose log to show, by name or id. Cortex's unless set."),
      lines: z.number().int().min(1).max(LOG_LINES_KEPT).optional().describe("How many lines (default 100)."),
      search: z.string().min(1).max(200).optional().describe("Only lines with this text, in any case."),
    },
    flags: {
      machine: { short: "m", value: "machine" },
      lines: { short: "n", value: "count" },
      search: { short: "s", value: "text" },
    },
  }),
] as const;
