import { z } from "zod";
import { command } from "./define.ts";

/** The most lines of the log Cortex keeps to show, and so the most `logs` gives. */
export const LOG_LINES_KEPT = 2000;

const maxAgents = z.string().regex(/^(?:\d{1,3}|default)$/, "A number, or `default` for one machine");
const limitedMachine = z.string().trim().min(1).max(100).optional();
const updateVersion = z.string().max(100).optional();
const updateInsiders = z.boolean().optional().describe("Take an Insiders release when that is newer.");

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
    mcp: {
      name: "pause_sail",
      title: "Pause Sail",
      description: () =>
        "Pause Sail, so it starts nothing new on any board. What is running finishes; stop_task stops the work on one task.",
      agents: false,
      apps: true,
      askFirst: true,
    },
  }),
  command({
    name: "sail resume",
    group: "sail",
    summary: "Let Sail start work again",
    keywords: ["unpause", "start"],
    right: "agentAsks",
    changes: true,
    mcp: {
      name: "resume_sail",
      title: "Resume Sail",
      description: () =>
        "Let Sail start work again after a pause, on every board and with everything that is switched on.",
      agents: false,
      apps: true,
      askFirst: true,
    },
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
      max: maxAgents.describe("The number of agents at once, or `default` for a machine to follow the others again."),
      machine: limitedMachine.describe("Only this machine, by its name or id."),
    },
    positionals: ["max"],
    flags: { machine: { short: "m", value: "name" } },
    right: "agentAsks",
    changes: true,
    mcp: {
      name: "set_agent_limits",
      title: "Change how many agents run at once",
      description: () =>
        "Set how many agents may run at once, on one machine or on each that has no limit of its own. Agents at work go on.",
      agents: false,
      apps: true,
      input: () => ({
        max: maxAgents.describe('The number of agents at once, or "default" for a machine to follow the others again.'),
        machine: limitedMachine.describe(
          "Only this machine, by its name (list_machines). Leave it out for all of them.",
        ),
      }),
      askFirst: true,
    },
  }),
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
