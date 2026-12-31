import { z } from "zod";
import { command } from "./define.ts";
import { projectRefField } from "./fields.ts";

// The models work runs on, the providers and accounts behind them, and T3 Code.

const machineField = z.string().trim().min(1).max(100).optional().describe("Only this machine, by its name or id.");

export const ACCOUNT_COMMANDS = [
  command({
    name: "models list",
    group: "settings",
    summary: "Show which model each kind of work runs on, and what the tiers stand for",
    keywords: ["tiers", "opus", "gpt", "effort", "operations"],
    examples: [{ run: "models list --available", does: "With the models your machines' programs offer" }],
    input: {
      available: z.boolean().optional().describe("List the models each provider's program offers too."),
    },
    board: "one",
  }),
  command({
    name: "models set",
    group: "settings",
    summary: "Change the model a kind of work runs on, or what a tier stands for",
    details:
      "A kind of work takes a tier (`light`, `standard`, `deep`), one of your own models by its name, `inherit` for the task's own, or a provider's model as `<provider>:<model>`. `none` goes back to its default.\n\nA tier, or one of your own models, takes a provider's model, and keeps those of the other providers. `<provider>:none` takes one out.",
    keywords: ["tiers", "effort", "operations"],
    examples: [
      { run: "models set pr-review deep", does: "Review pull requests on the deep tier" },
      { run: "models set pr-review none", does: "Back to its default" },
      {
        run: "models set deep claude-code:claude-opus-5-6 --effort high",
        does: "What the deep tier is in Claude Code",
      },
    ],
    input: {
      name: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .describe("The kind of work, the tier or the model, as `models list` has it."),
      model: z.string().trim().min(1).max(200).nullable().optional().describe("The model to use."),
      effort: z
        .string()
        .trim()
        .min(1)
        .max(20)
        .optional()
        .describe("How hard a provider's model works, such as `high`."),
      description: z
        .string()
        .trim()
        .max(300)
        .nullable()
        .optional()
        .describe("For a tier or a model of yours: what it is, in words."),
      prefer: z
        .string()
        .trim()
        .min(1)
        .max(40)
        .nullable()
        .optional()
        .describe("For a tier or a model of yours: the provider that runs it first."),
    },
    positionals: ["name", "model"],
    flags: {
      name: { value: "name" },
      model: { value: "model" },
      effort: { value: "effort" },
      description: { short: "d", value: "text" },
      prefer: { value: "provider" },
    },
    right: "agentAsks",
    spokenYes: true,
    changes: true,
    board: "one",
  }),
  command({
    name: "providers list",
    group: "settings",
    summary: "Show the providers' programs on each machine: version, sign-in and what is wrong",
    keywords: ["claude", "codex", "antigravity", "copilot", "cli", "installed"],
    input: { machine: machineField },
    flags: { machine: { short: "m", value: "name" } },
    board: "one",
  }),
  command({
    name: "providers rescan",
    group: "settings",
    summary: "Look again for the providers' programs and their models",
    keywords: ["refresh", "again", "detect"],
    input: { machine: machineField },
    flags: { machine: { short: "m", value: "name" } },
    // Kept in the record like any that can take a while, so a terminal can wait for it.
    changes: true,
    board: "one",
  }),
  command({
    name: "github status",
    group: "settings",
    summary: "Show how Cortex reaches GitHub, and which repositories it can use",
    keywords: ["gh", "app", "login", "pull requests"],
    board: "one",
  }),
  command({
    name: "github disconnect",
    group: "settings",
    summary: "Disconnect Cortex's GitHub App, for every board",
    details:
      "Connecting it again is done on the board, in Settings. The app itself stays on GitHub until you delete it there.",
    keywords: ["app", "logout", "remove"],
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "t3 status",
    group: "settings",
    summary: "Show each machine's T3 Code, and whether it has a project",
    keywords: ["t3 code", "threads"],
    input: { projectId: projectRefField.optional(), machine: machineField },
    positionals: ["projectId"],
    flags: {
      projectId: { value: "project", about: "Whether each machine's T3 Code has this project." },
      machine: { short: "m", value: "name" },
    },
    board: "one",
  }),
  command({
    name: "t3 add",
    group: "settings",
    summary: "Add a project to the T3 Code of the machines it is set up on",
    keywords: ["t3 code", "import"],
    input: { projectId: projectRefField, machine: machineField },
    positionals: ["projectId"],
    flags: { projectId: { value: "project" }, machine: { short: "m", value: "name" } },
    changes: true,
    board: "one",
  }),
] as const;
