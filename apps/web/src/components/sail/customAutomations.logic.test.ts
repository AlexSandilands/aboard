import type { CustomAutomation } from "@repo/contracts";
import { expect, it } from "vitest";
import { customFormToInput, formFromCustom } from "./customAutomations.logic";

type Agent = Extract<CustomAutomation["action"], { kind: "agent" }>;
type Saved = Pick<CustomAutomation, "trigger" | "filters" | "action">;

const agent = (over: Partial<Agent> = {}): Agent => ({
  kind: "agent",
  prompt: "Go",
  skill: "",
  model: "inherit",
  onPrBranch: false,
  allowedTools: [],
  inputs: [],
  slots: [],
  check: null,
  untrustedItems: true,
  ...over,
});
const everyTask = { labels: [], epicTasks: true };
const jql = { name: "jql", label: "JQL", type: "text" as const, default: "type = Bug", value: "project = X" };

it.each<[string, Saved]>([
  [
    "an agent on a task's column, with its tools, inputs and slots",
    {
      trigger: { kind: "status_change", to: "review", from: "in_progress" },
      filters: { labels: ["ui", "bug"], epicTasks: false },
      action: agent({
        prompt: "Run {{inputs.jql}}\n\n  - indented",
        skill: "triage",
        model: { tier: "deep" },
        mcpProvider: "codex",
        allowedTools: ["WebFetch(domain:a.example, b.example)", "mcp__gh__search"],
        inputs: [jql],
        slots: [{ name: "jira", label: "Jira tools", description: "search", tools: ["mcp__a__b", "mcp__a__c"] }],
      }),
    },
  ],
  [
    "an agent on a pull request's own branch",
    {
      trigger: { kind: "pr_event", event: "checks_failing" },
      filters: everyTask,
      action: agent({ onPrBranch: true }),
    },
  ],
  [
    "an agent every few minutes, behind a check script whose items are trusted",
    {
      trigger: { kind: "schedule", schedule: { kind: "minutes", everyMinutes: 15 } },
      filters: everyTask,
      action: agent({
        prompt: "Look at {{item.title}}",
        allowedTools: ["WebFetch"],
        check: { language: "python", body: "if x:\r\n    print('{}')\r\n", timeoutSeconds: 60 },
        untrustedItems: false,
      }),
    },
  ],
  [
    "a script, its indentation and line endings kept",
    {
      trigger: { kind: "schedule", schedule: { kind: "weekly", days: [1, 4], time: "08:30" } },
      filters: everyTask,
      action: {
        kind: "script",
        language: "python",
        body: "if x:\r\n    print(1)\r\n",
        timeoutSeconds: 45,
        inputs: [jql],
      },
    },
  ],
  [
    "a command every few hours",
    {
      trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 6 } },
      filters: everyTask,
      action: { kind: "shell", command: "make", timeoutSeconds: 60, inputs: [jql] },
    },
  ],
  [
    "a command on a task that sits too long",
    {
      trigger: { kind: "stale", status: "review", hours: 72 },
      filters: { labels: ["ui"], epicTasks: false },
      action: { kind: "shell", command: "make", timeoutSeconds: 60, inputs: [] },
    },
  ],
])("opening and saving %s changes nothing but what was edited", (_, saved) => {
  const form = formFromCustom({ name: "Ping", projectIds: ["p1"], ...saved });
  expect(customFormToInput({ ...form, name: "Renamed" })).toEqual({
    ok: true,
    input: { name: "Renamed", projectIds: ["p1"], ...saved },
  });
});
