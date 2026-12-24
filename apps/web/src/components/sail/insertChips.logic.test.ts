import { brandEnv } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { applyInsert, insertChips, readValue } from "./insertChips.logic";

const labels = (chips: ReturnType<typeof insertChips>) => chips.map((c) => c.label);

describe("insertChips", () => {
  it("inserts placeholders into a prompt, with the item only for a check's agent", () => {
    const chips = insertChips({ target: "prompt", inputs: ["days"] });
    expect(labels(chips)).toEqual(["project", "task", "pr.url", "automation", "inputs"]);
    expect(chips.find((c) => c.label === "project")?.options.map((o) => o.text)).toContain("{{project.repo_url}}");
    expect(chips.find((c) => c.label === "inputs")?.options[0]?.text).toBe("{{inputs.days}}");
    const checking = insertChips({ target: "prompt", inputs: [], hasTask: false, checking: true });
    expect(labels(checking)).toEqual(["project", "automation", "item"]);
  });

  it("reads code values from ctx, naming the environment variable as the other way", () => {
    const chips = insertChips({ target: "python", inputs: ["jira_key"] });
    const repo = chips.find((c) => c.label === "project")?.options.find((o) => o.label === "Repository URL");
    expect(repo).toEqual({
      label: "Repository URL",
      text: "ctx['project']['repoUrl']",
      also: `env: ${brandEnv("PROJECT_REPO_URL")}`,
    });
    expect(chips.find((c) => c.label === "inputs")?.options[0]?.text).toBe("ctx['inputs']['jira_key']");
  });

  it("leaves out the task and PR for a schedule, and the inputs when it has none", () => {
    const chips = insertChips({ target: "sh", inputs: [], hasTask: false });
    expect(labels(chips)).toEqual(["project", "automation"]);
  });
});

describe("readValue", () => {
  it("reads ctx in each language, and the environment in sh", () => {
    const name = brandEnv("PROJECT_NAME");
    expect(readValue("node", "project.name", name)).toBe("ctx.project.name");
    expect(readValue("python", "project.name", name)).toBe("ctx['project']['name']");
    expect(readValue("powershell", "project.name", name)).toBe("$ctx.project.name");
    expect(readValue("sh", "project.name", name)).toBe(`"$${name}"`);
    expect(readValue("node", "automation", brandEnv("AUTOMATION"))).toBe("ctx.automation");
  });

  it("doesn't fail on a task without a pull request", () => {
    expect(readValue("node", "pr.url", brandEnv("PR_URL"))).toBe("ctx.pr?.url");
    expect(readValue("python", "pr.url", brandEnv("PR_URL"))).toBe("(ctx['pr'] or {}).get('url', '')");
  });
});

describe("applyInsert", () => {
  it("replaces the selection and puts the cursor after the text", () => {
    expect(applyInsert("print()", 6, 6, "ctx.automation")).toEqual({ value: "print(ctx.automation)", cursor: 20 });
    expect(applyInsert("a XX b", 2, 4, "y")).toEqual({ value: "a y b", cursor: 3 });
  });
});
