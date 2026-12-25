import { BRAND, CustomAction, type BoardSkill, type MachineSkillSync } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  changedOn,
  changedOnText,
  duplicateName,
  keepChoices,
  machineSkillLine,
  pickedSkill,
  showsMachines,
  skillGroups,
  skillOfTarget,
  skillRow,
  skillRowId,
  usedBy,
} from "./skills.logic";

const skill = (name: string, source: BoardSkill["source"]): BoardSkill => ({
  name,
  description: null,
  body: `---\nname: ${name}\n---\nDo it.`,
  files: {},
  source,
  automationId: null,
  updatedAt: null,
  on: true,
});

const sync = (over: Partial<MachineSkillSync> = {}): MachineSkillSync => ({
  machineId: "m1",
  machineName: "engine",
  state: "synced",
  syncedAt: "2026-12-17T10:00:00.000Z",
  error: null,
  harnesses: [
    { harness: "claude", path: "~/.claude/skills", installed: ["triage"], differs: [], removed: [], kept: [] },
  ],
  others: [],
  ...over,
});

const changed = (names: string[]) => [
  { harness: "claude" as const, path: "~/.claude/skills", installed: [], differs: names, removed: [], kept: [] },
  {
    harness: "codex" as const,
    path: "~/.codex/skills",
    installed: [],
    differs: names.slice(0, 1),
    removed: [],
    kept: [],
  },
];

describe("the board's skills in Settings", () => {
  it("groups them built-ins first, leaving out an empty group", () => {
    const groups = skillGroups([skill("mine", "user"), skill("board", "builtin")]);
    expect(groups.map((g) => [g.label, g.skills.map((s) => s.name)])).toEqual([
      ["Built in", ["board"]],
      ["Yours", ["mine"]],
    ]);
  });

  it("picks the one asked for, else the first, and reads one from a settings target", () => {
    const skills = [skill("board", "builtin"), skill("mine", "user")];
    expect(pickedSkill(skills, "mine")?.name).toBe("mine");
    expect(pickedSkill(skills, "gone")?.name).toBe("board");
    expect(pickedSkill([], null)).toBeNull();
    expect(skillOfTarget(skillRowId("mine"))).toBe("mine");
    expect(skillOfTarget("agents.skills")).toBeNull();
  });

  it("says how a machine stands with a skill", () => {
    const triage = skill("triage", "user");
    const line = (over: Partial<MachineSkillSync>, on = true, connected = true) =>
      machineSkillLine({ ...triage, on }, sync(over), connected);
    expect(line({})).toEqual({ tone: "success", label: "Up to date" });
    expect(line({}, false)).toEqual({ tone: "muted", label: "Off" });
    expect(line({ harnesses: changed(["triage"]) })).toMatchObject({ tone: "warning", changed: true });
    // Off, there is nothing to choose between.
    expect(line({ harnesses: changed(["triage"]) }, false).changed).toBeUndefined();
    expect(line({ harnesses: changed(["other"]) }).label).toBe("Gets it at the next sync");
    expect(line({ harnesses: [] }).label).toBe("No provider that is on takes skills");
    expect(line({ state: "failed", error: "Couldn't sync" })).toEqual({ tone: "danger", label: "Couldn't sync" });
    expect(line({ state: "unsupported" }).label).toMatch(/update/);
    // A connected machine isn't told it syncs "when it connects".
    expect(line({ state: "never" }).label).toBe("Not synced yet");
    expect(line({ state: "never" }, true, false).label).toBe("Syncs when it connects");
  });

  it("names the agent apps whose copy was changed, and offers each one's version", () => {
    const triage = skill("triage", "user");
    const both = sync({ harnesses: changed(["triage"]) });
    expect(machineSkillLine(triage, both, true).label).toBe("Changed in Claude Code and Codex");
    expect(keepChoices(triage, both)).toEqual([
      { harness: "claude", label: "Keep Claude Code's" },
      { harness: "codex", label: "Keep Codex's" },
    ]);
    // Only the first has the other skill changed.
    const one = sync({ harnesses: changed(["other", "triage"]) });
    expect(machineSkillLine(triage, one, true).label).toBe("Changed in Claude Code");
    expect(keepChoices(triage, one)).toEqual([{ harness: "claude", label: "Keep that version" }]);
    const alone = sync({ harnesses: changed(["triage"]).slice(0, 1) });
    expect(machineSkillLine(triage, alone, true).label).toBe("Changed there by hand");
    expect(keepChoices(triage, sync())).toEqual([]);
  });

  it("lists the machines when there are several, and one alone only when something is up with it", () => {
    const triage = skill("triage", "user");
    expect(changedOn(triage, [sync(), sync({ harnesses: changed(["triage"]) })])).toHaveLength(1);
    expect(changedOnText([sync()])).toBe("Changed on engine");
    expect(changedOnText([sync(), sync({ machineName: "laptop" })])).toBe("Changed on engine, laptop");
    expect(changedOnText([sync(), sync(), sync()])).toBe("Changed on 3 machines");
    expect(skillRow(triage, sync(), "connected")).toMatchObject({ name: "engine", attention: false, offline: false });
    expect(skillRow(triage, sync({ harnesses: changed(["triage"]) }), "connected").attention).toBe(true);
    expect(skillRow(triage, sync(), "unreachable").offline).toBe(true);
    expect(showsMachines(triage, [])).toBe(false);
    expect(showsMachines(triage, [sync()])).toBe(false);
    expect(showsMachines(triage, [sync(), sync()])).toBe(true);
    expect(showsMachines(triage, [sync({ harnesses: changed(["triage"]) })])).toBe(true);
    expect(showsMachines(triage, [sync({ state: "failed" })])).toBe(true);
  });

  it("names a copy after the skill, numbered when that is taken, and never too long", () => {
    expect(duplicateName(`${BRAND.id}-review`, [])).toBe("my-review");
    expect(duplicateName("triage", [skill("My-Triage", "user"), skill("my-triage-2", "user")])).toBe("my-triage-3");
    expect(duplicateName("my-triage", [skill("my-triage", "user")])).toBe("my-triage-2");
    const long = "a".repeat(64);
    expect(duplicateName(long, [skill(`my-${"a".repeat(61)}`, "user")])).toBe(`my-${"a".repeat(59)}-2`);
  });

  it("finds what uses a skill: the settings, a project's own, Sail's automations and the user's", () => {
    const mine = { source: "global" as const, name: "Strict", path: "~/.claude/skills/strict/SKILL.md" };
    const action = CustomAction.parse({ kind: "agent", prompt: "Go", skill: "strict" });
    const from = {
      settings: { reviewSkill: { source: "builtin" as const }, planSkill: mine },
      projects: [{ id: "p1", title: "Alpha", reviewSkill: mine, planSkill: null }],
      scope: [
        { automation: "review_prs", effectiveConfig: { skill: { source: "builtin" } } },
        { automation: "fix_prs", effectiveConfig: { skill: mine } },
        { automation: "start_planned", effectiveConfig: { skill: { source: "builtin" } } },
      ],
      titleOf: (key: string) => key,
      custom: [{ id: "c1", name: "Triage", action }],
    };
    expect(usedBy("strict", from).map((use) => [use.label, use.to])).toEqual([
      ["Tasks › Planning skill", "tasks.planning.skill"],
      ["Alpha", "project.overrides"],
      ["fix_prs", "sail.automations.fix_prs"],
      ["Triage", "sail.automations.custom:c1"],
    ]);
    expect(usedBy("strict", from)[1]).toMatchObject({ project: "p1" });
    expect(usedBy(`${BRAND.id}-review`, from).map((use) => use.label)).toEqual(["Tasks › Review skill", "review_prs"]);
    expect(usedBy(BRAND.id, from)).toEqual([]);
  });
});
