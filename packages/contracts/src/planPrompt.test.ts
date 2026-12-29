import { describe, expect, it } from "vitest";
import { AGENT_HARNESSES } from "./providers/agentSessions.ts";
import { OFFERED_HARNESSES } from "./providers/providers.ts";
import { BRAND } from "./brand.ts";
import { PICK_STEP } from "./checkWithUser.ts";
import { DECIDED_HEADING } from "./planDepth.ts";
import { BUILTIN_PLAN_SKILL_BODY, planningSessionLabel, planTasksPrompt, taskNumberList } from "./planPrompt.ts";

const project = { id: "p-1", title: "Billing API" };
const tasks = [
  { id: "t-3", number: 3, title: "Add invoices" },
  { id: "t-4", number: 4, title: "Fix rounding" },
  { id: "t-7", number: 7, title: "Export CSV" },
];

describe("planTasksPrompt", () => {
  it("lists every task with its get_task call and embeds the built-in skill", () => {
    const prompt = planTasksPrompt({ project, tasks, skill: { source: "builtin" }, boardUrl: "http://x//" });
    expect(prompt).toContain(`Let's plan 3 tasks in the Billing API project on the ${BRAND.id} task board together.`);
    expect(prompt).toContain("Board: http://x/");
    expect(prompt).toContain('- #3 "Add invoices": get_task("t-3")');
    expect(prompt).toContain('- #7 "Export CSV": get_task("t-7")');
    expect(prompt).toContain("Don't implement anything.");
    expect(prompt).toContain(BUILTIN_PLAN_SKILL_BODY.trim());
    expect(prompt).toContain('label: "Planning #3, #4, #7"');
    for (const { idEnvVar } of OFFERED_HARNESSES.map((h) => AGENT_HARNESSES[h]))
      expect(prompt).toContain(`$${idEnvVar}`);
  });

  it("says on a task's own line what its Check with me asks of the plan, whichever skill is used", () => {
    const skill = { source: "project" as const, name: "plan-it", path: "/x/SKILL.md" };
    const [first, second, third] = tasks;
    const set = [{ ...first!, mockupFirst: true }, { ...second!, autoMerge: true }, third!];
    const lines = planTasksPrompt({ project, tasks: set, skill, boardUrl: "x" }).split("\n");
    expect(lines.find((l) => l.startsWith("- #3"))).toContain(
      'a Mockup phase whose last step is "The user picks a version"',
    );
    expect(lines.find((l) => l.startsWith("- #4"))).toContain("no step may wait for me");
    expect(lines.find((l) => l.startsWith("- #7"))).toBe('- #7 "Export CSV": get_task("t-7")');
  });

  it("points at a chosen skill instead of embedding the built-in one", () => {
    const skill = { source: "project" as const, name: "plan-it", path: "/repo/.claude/skills/plan-it/SKILL.md" };
    const prompt = planTasksPrompt({ project, tasks, skill, boardUrl: "http://x" });
    expect(prompt).toContain('read the skill "plan-it" at /repo/.claude/skills/plan-it/SKILL.md and follow it');
    expect(prompt).not.toContain("# Planning tasks");
  });

  it("asks for quick plans by the agent, before the skill that says to ask", () => {
    const own = { source: "project" as const, name: "plan-it", path: "/x/SKILL.md" };
    for (const skill of [{ source: "builtin" as const }, own]) {
      const prompt = planTasksPrompt({ project, tasks, skill, depth: "quick", boardUrl: "http://x" });
      expect(prompt).toContain(`Write quick plans for 3 tasks in the Billing API project`);
      expect(prompt).not.toContain("with me and save it");
      expect(prompt.indexOf("comes first wherever a skill")).toBeLessThan(prompt.indexOf("How to plan:"));
      expect(prompt).toContain("covers every task");
    }
    const one = planTasksPrompt({ project, tasks: tasks.slice(0, 1), skill: own, depth: "quick", boardUrl: "x" });
    expect(one).toContain("Write a quick plan for a task in");
    expect(one).not.toContain("covers every task");
    expect(BUILTIN_PLAN_SKILL_BODY).toContain("## Quick plan");
    expect(BUILTIN_PLAN_SKILL_BODY.replace(/\s+/g, " ")).toContain(`**${DECIDED_HEADING}**`);
    expect(BUILTIN_PLAN_SKILL_BODY).toContain("Stop and ask only when something is really the user's to decide");
  });

  it("speaks of one task in the singular", () => {
    const prompt = planTasksPrompt({ project, tasks: tasks.slice(0, 1), skill: { source: "builtin" }, boardUrl: "x" });
    expect(prompt).toContain("Let's plan a task in the Billing API project");
  });
});

describe("planning helpers", () => {
  it("joins task numbers for prose and labels", () => {
    expect(taskNumberList(tasks)).toBe("#3, #4 and #7");
    expect(taskNumberList(tasks.slice(0, 1))).toBe("#3");
    expect(planningSessionLabel(tasks)).toBe("Planning #3, #4, #7");
  });

  it("prints the plan before asking, and restates it last", () => {
    expect(BUILTIN_PLAN_SKILL_BODY).toContain("Print the plan first");
    expect(BUILTIN_PLAN_SKILL_BODY).toContain("Only then ask");
    expect(BUILTIN_PLAN_SKILL_BODY).toContain("restate what was saved");
  });

  it("asks when the task checks with the user, and plans each choice its own way", () => {
    const flat = BUILTIN_PLAN_SKILL_BODY.replace(/\s+/g, " ");
    expect(flat).toContain('checkWithUser: "never" | "before_merge" | "mockup_first"');
    expect(flat).toContain("no step may wait for them");
    expect(flat).toContain(`a Mockup phase whose last step is "${PICK_STEP}"`);
  });

  it("saves when the task checks with the user before its plan, and moves it to Planned after both", () => {
    const saving = BUILTIN_PLAN_SKILL_BODY.split("## Saving")[1]!;
    const at = ["checkWithUser)", "`set_plan(", "`update_task(task, labels)`", '`move_task(task, "planned")`'].map(
      (text) => saving.indexOf(text),
    );
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it("puts a step only the user can do last, after the PR step, and keeps Screen capture out of that", () => {
    // The body is hard-wrapped, so compare it with line breaks collapsed.
    const flat = BUILTIN_PLAN_SKILL_BODY.replace(/\s+/g, " ");
    expect(flat).toContain("A step only the user can do");
    expect(flat).toContain("stops an unattended Sail run");
    expect(flat).toContain("put it last, after the PR step, as a check for the user");
    expect(flat).toContain("A Screen capture step isn't one; the agent takes it in a browser");
    expect(flat).toContain(
      "A choice later steps build on (a UI direction from a mockup, say) can't go last: set the task to Mockup first " +
        "(below), or, when the user is there and wants to settle it now, publish the mockup and get their pick while " +
        "planning, and put the pick and the mockup link in the plan context.",
    );
  });

  it("adds a screen capture step to UI tasks, with what to capture and how to attach it", () => {
    expect(BUILTIN_PLAN_SKILL_BODY).toContain("UI tasks need a screen capture step");
    expect(BUILTIN_PLAN_SKILL_BODY).toContain("before any review or PR step");
    expect(BUILTIN_PLAN_SKILL_BODY).toContain("narrow (phone) width");
    expect(BUILTIN_PLAN_SKILL_BODY).toContain("images: [absolute paths]");
    const prompt = planTasksPrompt({ project, tasks, skill: { source: "builtin" }, boardUrl: "http://x" });
    expect(prompt).toContain("UI tasks need a screen capture step");
  });
});
