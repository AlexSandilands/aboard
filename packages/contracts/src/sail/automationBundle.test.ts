import { describe, expect, it } from "vitest";
import {
  actionRunsCode,
  AUTOMATION_BUNDLE_FORMAT,
  automationBundle,
  bundleToDefinition,
  parseAutomationBundle,
  PLAIN_BUNDLE_VERSION,
} from "./automationBundle.ts";
import {
  checkCustomDefinition,
  CreateCustomAutomationInput,
  CustomAction,
  CustomTrigger,
  type CustomDefinition,
} from "./customAutomations.ts";

/** An agent action with a `check` of any shape, however the action's own schema treats one. */
const withCheck = (agent: CustomAction, check: unknown): CustomAction => Object.assign({}, agent, { check });

const definition = (): CustomDefinition => ({
  name: "Triage",
  trigger: CustomTrigger.parse({ kind: "status_change", to: "review" }),
  filters: { labels: ["bug"], epicTasks: false },
  action: CustomAction.parse({
    kind: "agent",
    prompt: "Run {{inputs.jql}}",
    skill: "triage",
    allowedTools: ["WebFetch"],
    inputs: [{ name: "jql", label: "JQL", value: "type = Bug" }],
    slots: [{ name: "jira", label: "Jira tools", description: "search", tools: ["mcp__issue-tracker__search_jira"] }],
  }),
});

describe("automation bundles", () => {
  it("leaves out the sharer's slot tools, and keeps input values as defaults and the filters", () => {
    const bundle = automationBundle(definition(), { name: "triage", body: "---\nname: triage\n---\nDo it" });
    expect(bundle).toMatchObject({
      format: AUTOMATION_BUNDLE_FORMAT,
      version: PLAIN_BUNDLE_VERSION,
      filters: { labels: ["bug"], epicTasks: false },
      inputs: [{ name: "jql", default: "type = Bug" }],
      slots: [{ name: "jira", label: "Jira tools", description: "search" }],
      skill: { name: "triage" },
    });
    const json = JSON.stringify(bundle);
    expect(json).not.toContain("search_jira");
    expect(bundle.action).toMatchObject({ kind: "agent", allowedTools: ["WebFetch"], inputs: [], slots: [] });
  });

  it("round-trips through JSON into a definition with the importer's values", () => {
    const parsed = parseAutomationBundle(JSON.parse(JSON.stringify(automationBundle(definition()))));
    if (!parsed.ok) throw new Error(parsed.error);
    const input = bundleToDefinition(parsed.bundle, {
      inputs: { jql: "project = X" },
      slots: { jira: ["mcp__atlassian__search"] },
      projectIds: ["p2"],
    });
    const def = CreateCustomAutomationInput.parse(input);
    expect(checkCustomDefinition(def)).toBeNull();
    expect(def.filters).toEqual({ labels: ["bug"], epicTasks: false });
    expect(def.projectIds).toEqual(["p2"]);
    expect(def.action).toMatchObject({
      inputs: [{ name: "jql", value: "project = X", default: "type = Bug" }],
      slots: [{ name: "jira", tools: ["mcp__atlassian__search"] }],
    });
  });
});

describe("automation bundles that carry a script", () => {
  const script = { kind: "script", language: "python", body: "print('x')\n  # kept\n" } as const;
  const scripted = (): CustomDefinition => ({ ...definition(), action: CustomAction.parse(script) });

  it("refuses a script in a version 1 file, which an older board would read without it", () => {
    const file = { ...automationBundle(scripted()), version: PLAIN_BUNDLE_VERSION };
    expect(parseAutomationBundle(file)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/needs a version 2 file/),
    });
  });

  it("counts a command, a script and a check script as code, and a plain agent as none", () => {
    expect(actionRunsCode(CustomAction.parse({ kind: "shell", command: "make" }))).toBe(true);
    expect(actionRunsCode(CustomAction.parse(script))).toBe(true);
    expect(actionRunsCode(withCheck(definition().action, { language: "sh", body: "ls" }))).toBe(true);
    expect(actionRunsCode(definition().action)).toBe(false);
  });
});
