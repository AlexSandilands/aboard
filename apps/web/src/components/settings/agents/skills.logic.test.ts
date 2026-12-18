import type { BoardSkill, MachineSkillSync } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  differing,
  fleetSkillsLine,
  machineMode,
  pickedSkill,
  skillGroups,
  skillOfTarget,
  skillRowId,
  syncLine,
} from "./skills.logic";

const skill = (name: string, source: BoardSkill["source"]): BoardSkill => ({
  name,
  description: null,
  body: `---\nname: ${name}\n---\nDo it.`,
  files: {},
  source,
  automationId: null,
  updatedAt: null,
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
  choices: [],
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

  it("reads a machine's choice for a skill, the board's text when it has none", () => {
    const choices = [{ name: "Triage", mode: "override" as const, body: "Mine", updatedAt: "x" }];
    expect(machineMode(sync({ choices }), "triage")).toEqual({ mode: "override", body: "Mine" });
    expect(machineMode(sync(), "triage")).toEqual({ mode: "default", body: null });
  });

  it("says how a machine stands, and which copies were changed there and where", () => {
    expect(syncLine(sync(), true)).toEqual({ tone: "success", label: "Up to date" });
    expect(syncLine(sync({ harnesses: changed(["a", "b"]) }), true)).toMatchObject({
      tone: "warning",
      label: expect.stringMatching(/^2 differ/),
    });
    expect(syncLine(sync({ state: "failed", error: "Couldn't sync" }), true)).toEqual({
      tone: "danger",
      label: "Couldn't sync",
    });
    expect(syncLine(sync({ state: "unsupported" }), true).tone).toBe("muted");
    // A connected machine isn't told it syncs "once it connects" (U17).
    expect(syncLine(sync({ state: "never" }), true).label).toBe("Not synced yet");
    expect(syncLine(sync({ state: "never" }), false).label).toBe("Syncs when it connects");
    expect(differing(sync({ harnesses: changed(["a", "b"]) }))).toEqual([
      { name: "a", where: ["~/.claude/skills", "~/.codex/skills"] },
      { name: "b", where: ["~/.claude/skills"] },
    ]);
  });

  it("gives the Fleet card one line once a machine was synced", () => {
    expect(fleetSkillsLine(sync())).toEqual({ tone: "success", label: "Skills: up to date" });
    expect(fleetSkillsLine(sync({ harnesses: changed(["a"]) }))?.label).toBe("Skills: 1 differs");
    expect(fleetSkillsLine(sync({ state: "never" }))).toBeNull();
    expect(fleetSkillsLine(undefined)).toBeNull();
  });
});
