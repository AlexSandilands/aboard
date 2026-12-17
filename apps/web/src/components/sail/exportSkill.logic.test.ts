import type { BoardSkill, CustomAutomation, Machine, MachineSkillSync } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { skillReaders, skillToRead } from "./exportSkill.logic";

const agent = (skill?: string) =>
  ({ action: { kind: "agent", prompt: "x", ...(skill ? { skill } : {}) } }) as CustomAutomation;
const held = [{ name: "Triage" }] as BoardSkill[];
const sync = (machineId: string, over: Partial<MachineSkillSync>) =>
  ({ machineId, others: [], ...over }) as MachineSkillSync;
const machine = (id: string) => ({ id }) as Machine;

describe("exporting an automation's skill", () => {
  it("looks on a machine only for a skill the board doesn't hold", () => {
    expect(skillToRead(agent("triage"), held)).toBeNull();
    expect(skillToRead(agent(), held)).toBeNull();
    expect(skillToRead(agent("deploy"), held)).toBe("deploy");
    // Not before the board's list is read.
    expect(skillToRead(agent("deploy"), undefined)).toBeNull();
  });

  it("offers the machines that said they have it, or haven't said yet", () => {
    const syncs = [
      sync("has", { state: "synced", others: [{ name: "Deploy", description: null, root: "~/.claude/skills" }] }),
      sync("lacks", { state: "synced" }),
      sync("old", { state: "unsupported" }),
      sync("new", { state: "never" }),
    ];
    const why = skillReaders(syncs, "deploy");
    expect(["has", "lacks", "old", "new", "unknown"].map((id) => why(machine(id)))).toEqual([
      null,
      "No skill called deploy",
      "Can't read its skills: update it",
      null,
      null,
    ]);
  });
});
