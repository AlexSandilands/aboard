import { describe, expect, it } from "vitest";
import { brandEnv } from "../brand.ts";
import {
  checkCustomDefinition,
  CustomAction,
  CustomTrigger,
  inputEnvName,
  renderCustomPrompt,
  type CustomValues,
} from "./customAutomations.ts";

const values: CustomValues = {
  automation: "Ping",
  task: { id: "t1", number: 42, title: "Fix it", status: "review" },
  pr: { url: "https://github.com/o/r/pull/1" },
  project: { name: "Alpha", path: "/work/alpha" },
};

describe("checkCustomDefinition", () => {
  const filters = { labels: [], epicTasks: true };
  const shell = { kind: "shell" as const, command: "make", timeoutSeconds: 60, inputs: [] };
  const agent = CustomAction.parse({ kind: "agent", prompt: "Go" }) as Extract<CustomAction, { kind: "agent" }>;

  it("refuses placeholders in a shell command and unknown ones in a prompt", () => {
    const trigger = CustomTrigger.parse({ kind: "blocker_finished" });
    expect(checkCustomDefinition({ trigger, filters, action: { ...shell, command: "echo {{task.title}}" } })).toMatch(
      brandEnv("TASK_TITLE"),
    );
    expect(checkCustomDefinition({ trigger, filters, action: { ...agent, prompt: "{{task.body}}" } })).toMatch(
      /isn't a placeholder/,
    );
  });

  it("refuses placeholders in a script body like in a shell command", () => {
    const trigger = CustomTrigger.parse({ kind: "blocker_finished" });
    const script = CustomAction.parse({ kind: "script", language: "node", body: "console.log(1)" }) as Extract<
      CustomAction,
      { kind: "script" }
    >;
    expect(checkCustomDefinition({ trigger, filters, action: script })).toBeNull();
    // `{{count}}` isn't a placeholder: in a script it is text (an f-string escape, a template).
    expect(
      checkCustomDefinition({ trigger, filters, action: { ...script, body: 'print(f"{{count}} of {{ total }}")' } }),
    ).toBeNull();
    expect(checkCustomDefinition({ trigger, filters, action: { ...script, body: "echo({{task.title}})" } })).toMatch(
      /Scripts aren't filled in.*TASK_TITLE/,
    );
  });
});

describe("an agent action's allowed tools", () => {
  const parse = (allowedTools?: string[]) =>
    CustomAction.safeParse({ kind: "agent", prompt: "Go", ...(allowedTools ? { allowedTools } : {}) });

  it("refuses anything else", () => {
    for (const bad of [
      "",
      "issue-tracker",
      "mcp__",
      "mcp__*",
      "mcp__issue*__search_jira",
      "mcp__a b",
      "webfetch",
      "WebFetch(",
      // Shell tools would sidestep the Bash push and merge deny rules.
      "Bash",
      "Bash(gh pr view *)",
      "PowerShell",
    ]) {
      expect(parse([bad]).success).toBe(false);
    }
  });
});

describe("check scripts", () => {
  const filters = { labels: [], epicTasks: true };
  const schedule = CustomTrigger.parse({ kind: "schedule", schedule: { kind: "hourly", everyHours: 1 } });
  const check = { language: "node", body: 'console.log(\'{"key":"a"}\')' };
  const agent = (extra: Record<string, unknown> = {}) =>
    CustomAction.parse({ kind: "agent", prompt: "Look at {{item.title}}", check, ...extra });

  it("fills {{item}} and {{item.<field>}} as data, once", () => {
    const item = { key: "pr-1", title: "Say {{inputs.x}}", pr: { number: 7, labels: ["a"] }, n: 0, none: null };
    const render = (template: string) => renderCustomPrompt(template, { ...values, inputs: { x: "X" }, item });
    expect(render("{{item.title}}")).toBe("Say {{inputs.x}}");
    expect(render("{{ item.pr.number }}/{{item.pr.labels}}/{{item.n}}")).toBe('7/["a"]/0');
    expect(render("[{{item.missing}}][{{item.none}}][{{item.title.length}}]")).toBe("[][][]");
    expect(JSON.parse(render("{{item}}"))).toEqual(item);
    // No item (a prompt previewed without one) leaves them empty.
    expect(renderCustomPrompt("[{{item.title}}]", values)).toBe("[]");
  });

  it("refuses other tools for untrusted items, and placeholders in the check script", () => {
    expect(
      checkCustomDefinition({ trigger: schedule, filters, action: agent({ allowedTools: ["mcp__jira"] }) }),
    ).toMatch(/only the board's tools/);
    expect(
      checkCustomDefinition({
        trigger: schedule,
        filters,
        action: agent({ allowedTools: ["mcp__jira"], untrustedItems: false }),
      }),
    ).toBeNull();
    expect(
      checkCustomDefinition({
        trigger: schedule,
        filters,
        action: agent({ check: { ...check, body: "echo {{project.path}}" } }),
      }),
    ).toMatch(/The check script isn't filled in.*PROJECT_PATH/);
  });
});

describe("where an action runs", () => {
  it("refuses {{vars.x}} in a prompt, saying what took the place of variables, and any input in a command", () => {
    const trigger = CustomTrigger.parse({ kind: "blocker_finished" });
    const filters = { labels: [], epicTasks: true };
    const agent = CustomAction.parse({ kind: "agent", prompt: "Key {{vars.jira_key}}" });
    expect(checkCustomDefinition({ trigger, filters, action: agent })).toMatch(
      /there are no variables any more: give it an input, and read \{\{inputs\.jira_key\}\}/,
    );
    const shell = CustomAction.parse({ kind: "shell", command: "echo {{inputs.days}}" });
    expect(checkCustomDefinition({ trigger, filters, action: shell })).toMatch(inputEnvName("days"));
  });
});
