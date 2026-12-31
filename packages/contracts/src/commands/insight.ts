import { z } from "zod";
import { LabelHue, LABEL_MAX_LENGTH } from "../labels.ts";
import { NotificationKind } from "../notifications.ts";
import { STATS_PERIODS } from "../stats.ts";
import { command } from "./define.ts";
import { taskField, typedTask } from "./fields.ts";

// What the board tells its owner: notifications, stats, usage, plan limits, and the labels tasks are sorted by.

const weeks = z
  .enum(STATS_PERIODS.map(String) as ["1", "4", "12", "52"])
  .optional()
  .describe("How many weeks back.");
const projects = z.array(z.string().trim().min(1).max(500)).max(100).optional().describe("Only this project's.");
const projectsFlag = { name: "project", value: "project", about: "Only this project, by its name, repository or id." };

export const INSIGHT_COMMANDS = [
  command({
    name: "notifications list",
    group: "insight",
    summary: "List what the board told you, newest first",
    keywords: ["inbox", "bell", "alerts"],
    input: {
      unread: z.boolean().optional().describe("Only those you haven't read."),
      kind: NotificationKind.optional().describe("Only of this kind."),
      limit: z.number().int().min(1).max(200).optional().describe("How many (default 20)."),
    },
    flags: { unread: { short: "u" }, kind: { value: "kind" }, limit: { short: "n", value: "count" } },
    board: "one",
  }),
  command({
    name: "notifications read",
    group: "insight",
    summary: "Mark notifications read: some, a task's, or all of them",
    keywords: ["inbox", "clear", "dismiss"],
    examples: [
      { run: "notifications read --all", does: "Clear the bell" },
      { run: "notifications read --task 42", does: "Those about one task" },
    ],
    input: {
      ids: z
        .array(z.string().trim().min(4, "At least the first 4 characters of its id").max(100))
        .max(200)
        .optional()
        .describe("A notification, by its id or the start of it."),
      task: taskField.optional(),
      all: z.boolean().optional().describe("Every one there is."),
    },
    positionals: ["ids"],
    flags: { ids: { value: "id" }, task: { short: "t", value: "task", about: `Those about this task. ${typedTask}` } },
    changes: true,
    board: "one",
  }),
  command({
    name: "stats",
    group: "insight",
    summary: "Show what got done, how long it took and how reviews and Sail did, against the period before",
    keywords: ["trends", "statistics", "velocity", "throughput", "numbers"],
    examples: [{ run: "stats --weeks 4 --project Aboard", does: "One project's last four weeks" }],
    input: { weeks, projects },
    flags: { weeks: { short: "w", value: "weeks" }, projects: projectsFlag },
    board: "one",
  }),
  command({
    name: "usage",
    group: "insight",
    summary: "Show the tokens agents used and what they would cost, for a task or a period",
    details: "Costs are what the tokens would cost over the providers' APIs, not what a subscription charges.",
    keywords: ["tokens", "cost", "spend", "money", "price"],
    examples: [
      { run: "usage", does: "The last 12 weeks, by model and kind of work" },
      { run: "usage 42", does: "One task's, by session" },
    ],
    input: { task: taskField.optional(), weeks, projects },
    positionals: ["task"],
    flags: {
      task: { value: "task", about: `Only this task's. ${typedTask}` },
      weeks: { short: "w", value: "weeks" },
      projects: projectsFlag,
    },
    board: "task",
  }),
  command({
    name: "limits",
    group: "insight",
    summary: "Show how much of each provider's plan is used, and when it starts over",
    details: "`sail limits` is another thing: how many agents run at once.",
    keywords: ["quota", "plan", "subscription", "rate limit", "weekly", "remaining"],
    input: { refresh: z.boolean().optional().describe("Ask the providers again now, at most once a minute.") },
    board: "one",
  }),
  command({
    name: "labels list",
    group: "insight",
    summary: "List the labels in use, with how many tasks have each",
    keywords: ["tags", "colors"],
    board: "one",
  }),
  command({
    name: "labels colour",
    group: "insight",
    summary: "Give a label a colour of your choice",
    keywords: ["tags", "color", "hue"],
    examples: [
      { run: "labels colour bug 0", does: "Red. 120 is green and 240 is blue" },
      { run: "labels colour bug none", does: "Back to the colour it gets by itself" },
    ],
    input: {
      label: z.string().trim().min(1).max(LABEL_MAX_LENGTH).describe("The label."),
      hue: LabelHue.nullable().describe("Its hue in degrees, from 0 to 359, or `none`."),
    },
    positionals: ["label", "hue"],
    flags: { label: { value: "label" }, hue: { value: "hue" } },
    changes: true,
    board: "one",
  }),
] as const;
