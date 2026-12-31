import { z } from "zod";
import { SailRunOutcome } from "../sail/sailRunHistory.ts";
import { SailMode } from "../sail/sail.ts";
import { command } from "./define.ts";
import { projectRefField, taskField, typedTask } from "./fields.ts";

// Sail (docs/features/sail.md): what it does, and its switches. The automations themselves are in automations.ts.

const maxAgents = z.string().regex(/^(?:\d{1,3}|default)$/, "A number, or `default` for one machine");
const limitedMachine = z.string().trim().min(1).max(100).optional();

const automationName = z.string().trim().min(1).max(200);
const run = z
  .string()
  .trim()
  .min(4, "At least the first 4 characters of its id")
  .max(100)
  .describe("The run, by its id or the start of it. `sail runs` lists them.");

/** The most runs one page has. */
const RUNS_SHOWN_MAX = 100;

export const SAIL_COMMANDS = [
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
    name: "sail runs",
    group: "sail",
    summary: "List what Sail did, or show one of its runs in full",
    keywords: ["history", "failed", "errors", "automation"],
    examples: [
      { run: "sail runs --outcome failed", does: "What failed" },
      { run: 'sail runs --automation "Review PRs" --project Aboard', does: "One automation's, in one project" },
      { run: "sail runs 1a2b3c4d", does: "One run, with what it said and why it failed" },
    ],
    input: {
      run: run.optional(),
      task: taskField.optional(),
      projectId: projectRefField.optional(),
      automation: automationName.optional().describe("Only this automation's, by its title or key."),
      outcome: SailRunOutcome.optional().describe("Only those that ended this way."),
      search: z.string().trim().min(1).max(200).optional().describe("Only those whose text has this."),
      limit: z.number().int().min(1).max(RUNS_SHOWN_MAX).optional().describe("How many (default 20)."),
      after: z.string().min(1).max(300).optional().describe("Go on after a page, with what it ended with."),
    },
    positionals: ["run"],
    flags: {
      run: { value: "run" },
      task: { short: "t", value: "task", about: `Only this task's. ${typedTask}` },
      projectId: { name: "project", value: "project", about: "Only this project's, by its name, repository or id." },
      automation: { value: "name" },
      outcome: { value: "outcome" },
      search: { short: "s", value: "text" },
      limit: { short: "n", value: "count" },
      after: { value: "page" },
    },
    board: "one",
  }),
  command({
    name: "sail retry",
    group: "sail",
    summary: "Let Sail try a failed run again",
    details:
      "Its next pass takes it up, within a minute, if there is still something to do. `tasks retry` finds a task's.",
    keywords: ["again", "rerun"],
    input: { run },
    positionals: ["run"],
    flags: { run: { value: "run" } },
    changes: true,
    board: "one",
  }),
  command({
    name: "sail dismiss",
    group: "sail",
    summary: "Take a run that needs attention off the list: it has been dealt with",
    keywords: ["attention", "flag", "clear"],
    input: { run },
    positionals: ["run"],
    flags: { run: { value: "run" } },
    changes: true,
    board: "one",
  }),
  command({
    name: "sail set",
    group: "sail",
    summary: "Switch an automation on or off, or change its settings",
    details:
      "It is for every project of every board, unless `--project` or `--epic` names one. `automations list <name>` shows an automation's settings, by the names `--set` takes.\n\nSwitching on one of your own automations, or changing its settings, waits for your yes whoever runs it, as it can run a script on your machine.",
    keywords: ["enable", "disable", "switch", "preview", "configure", "automation"],
    examples: [
      { run: 'sail set "Review PRs" on', does: "Switch one on for every project" },
      { run: 'sail set "Review PRs" off --project Aboard', does: "Not in this project" },
      { run: 'sail set "Review PRs" --set rounds=3', does: "Change one of its settings" },
      { run: 'sail set "Review PRs" inherit --project Aboard --set rounds=none', does: "Follow the board again" },
    ],
    input: {
      automation: automationName.describe("The automation, by its title or key. `automations list` has them."),
      mode: SailMode.optional().describe(
        "`preview` only records what it would do, though the check script of one of your own runs for real there too, and `inherit` follows the project or the board. Its switch stays as it is unless set.",
      ),
      projectId: projectRefField.optional(),
      epic: z.string().min(1).optional().describe("Only for this epic's tasks, by its number."),
      set: z
        .array(z.string().min(3).max(20_000))
        .max(50)
        .optional()
        .describe("A setting and its value, as `name=value`. `none` as the value goes back to what it was without it."),
    },
    positionals: ["automation", "mode"],
    flags: {
      automation: { value: "automation" },
      mode: { value: "mode" },
      projectId: { name: "project", value: "project", about: "Only for this project, by its name, repository or id." },
      epic: { value: "epic" },
      set: { short: "s", value: "name=value" },
    },
    right: "agentAsks",
    spokenYes: true,
    changes: true,
    board: "one",
  }),
] as const;
