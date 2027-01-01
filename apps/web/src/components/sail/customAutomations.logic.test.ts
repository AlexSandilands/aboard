import { type CustomAutomation } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { customFormToInput, emptyCustomForm, emptyFormSlots, formFromCustom } from "./customAutomations.logic";

const custom = (over: Partial<CustomAutomation>): CustomAutomation => ({
  id: "c1",
  name: "Ping",
  trigger: { kind: "status_change", to: "review", from: null },
  filters: { labels: [], epicTasks: true },
  action: { kind: "shell", command: "make", timeoutSeconds: 60, inputs: [] },
  armedAt: "2026-10-01T00:00:00.000Z",
  armedProjects: {},
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  ...over,
});

const NL = String.fromCharCode(10);

describe("custom automation form", () => {
  it("drops the pull request branch switch when the trigger becomes a schedule, which has no pull request", () => {
    const form = {
      ...emptyCustomForm(),
      name: "A",
      prompt: "Go",
      onPrBranch: true,
      triggerKind: "schedule" as const,
      scheduleKind: "interval" as const,
      unit: "minutes" as const,
      every: "15",
    };
    expect(customFormToInput(form)).toMatchObject({ ok: true, input: { action: { onPrBranch: false } } });
  });

  it("round-trips a scheduled agent every few minutes", () => {
    const saved = custom({
      trigger: { kind: "schedule", schedule: { kind: "minutes", everyMinutes: 15 } },
      action: {
        kind: "agent",
        prompt: "Go",
        skill: "orchestrate",
        model: "inherit",
        onPrBranch: false,
        allowedTools: [],
        inputs: [],
        slots: [],
        check: null,
        untrustedItems: true,
      },
    });
    expect(customFormToInput(formFromCustom(saved))).toEqual({
      ok: true,
      input: { name: saved.name, trigger: saved.trigger, filters: saved.filters, action: saved.action, projectIds: [] },
    });
  });

  it("round-trips an agent's check script through the editor's fields", () => {
    const saved = custom({
      trigger: { kind: "schedule", schedule: { kind: "minutes", everyMinutes: 15 } },
      action: {
        kind: "agent",
        prompt: "Look at {{item.title}}",
        skill: "",
        model: "inherit",
        onPrBranch: false,
        allowedTools: [],
        inputs: [],
        slots: [],
        check: { language: "python", body: "print('{}')", timeoutSeconds: 60 },
        untrustedItems: false,
      },
    });
    expect(customFormToInput({ ...formFromCustom(saved), name: "Renamed" })).toMatchObject({
      ok: true,
      input: { name: "Renamed", action: saved.action },
    });
  });

  it("round-trips inputs and slots, with a slot's tools one per line, and numbers the one that is wrong", () => {
    const saved = custom({
      action: {
        kind: "agent",
        prompt: "Run {{inputs.jql}}",
        skill: "",
        model: "inherit",
        onPrBranch: false,
        allowedTools: [],
        inputs: [{ name: "jql", label: "JQL", type: "text", default: "type = Bug", value: "project = X" }],
        slots: [{ name: "jira", label: "Jira tools", description: "search", tools: ["mcp__a__b", "mcp__a__c"] }],
        check: null,
        untrustedItems: true,
      },
    });
    const form = formFromCustom(saved);
    expect(form.slots[0]!.tools).toBe(["mcp__a__b", "mcp__a__c"].join(NL));
    expect(form.inputs[0]).toMatchObject({ value: "project = X", default: "type = Bug" });
    expect(customFormToInput(form)).toMatchObject({ ok: true, input: { action: saved.action } });
    expect(customFormToInput({ ...form, slots: [{ ...form.slots[0]!, tools: "Bash" }] })).toEqual({
      ok: false,
      error: expect.stringMatching(/^Tool slot 1:/),
    });
    expect(customFormToInput({ ...form, inputs: [{ ...form.inputs[0]!, name: "Bad Name" }] })).toEqual({
      ok: false,
      error: expect.stringMatching(/^Input 1:/),
    });
    expect(customFormToInput({ ...form, prompt: "{{inputs.nope}}" })).toEqual({
      ok: false,
      error: expect.stringContaining("no input is called nope"),
    });
    expect(emptyFormSlots({ slots: [{ ...form.slots[0]!, tools: " " }, form.slots[0]!] })).toHaveLength(1);
  });

  it("round-trips a saved automation", () => {
    const saved = custom({
      trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 6 } },
      filters: { labels: [], epicTasks: true },
    });
    const result = customFormToInput(formFromCustom(saved));
    expect(result).toEqual({
      ok: true,
      input: { name: saved.name, trigger: saved.trigger, filters: saved.filters, action: saved.action, projectIds: [] },
    });
  });
});

describe("a script automation in the form", () => {
  const action = {
    kind: "script" as const,
    language: "python" as const,
    body: "if x:\r\n    print(1)\r\n",
    timeoutSeconds: 45,
    inputs: [],
  };

  it("is saved back as it was, indentation and line endings kept", () => {
    const saved = custom({ action });
    const form = formFromCustom(saved);
    expect(form.actionKind).toBe("script");
    expect(customFormToInput(form)).toMatchObject({ ok: true, input: { action } });
  });
});
