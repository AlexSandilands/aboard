import {
  skillsThatDiffer,
  type BoardSkill,
  type MachineSkillMode,
  type MachineSkillSync,
  type SkillSource,
} from "@repo/contracts";
import type { StatusTone } from "../shell/settingsLayout";

// Settings › Agents › Skills (docs/features/mcp.md#the-boards-skills): the board's skills in groups, and how each
// machine stands with them.

const GROUP_LABELS: Record<SkillSource, string> = {
  builtin: "Built in",
  user: "Yours",
  automation: "From automations",
};

/** The library in its groups, built-ins first, leaving out a group with nothing in it. */
export function skillGroups(
  skills: readonly BoardSkill[],
): Array<{ source: SkillSource; label: string; skills: BoardSkill[] }> {
  return (["builtin", "user", "automation"] as const)
    .map((source) => ({ source, label: GROUP_LABELS[source], skills: skills.filter((s) => s.source === source) }))
    .filter((group) => group.skills.length > 0);
}

/** The skill picked, else the first: a deleted one falls back rather than leaving the detail empty. */
export function pickedSkill(skills: readonly BoardSkill[], picked: string | null): BoardSkill | null {
  return skills.find((s) => s.name === picked) ?? skills[0] ?? null;
}

/** A skill's row id, a settings target (`agents.skills.skill-<name>`). */
export const skillRowId = (name: string) => `agents.skills.skill-${name}`;

/** The skill a settings target names, if it names one. */
export function skillOfTarget(target: string): string | null {
  const prefix = "agents.skills.skill-";
  return target.startsWith(prefix) ? target.slice(prefix.length) : null;
}

/** What the machine was told for a skill: the board's text, none, or its own. */
export function machineMode(sync: MachineSkillSync, name: string): { mode: MachineSkillMode; body: string | null } {
  const choice = sync.choices.find((c) => c.name.toLowerCase() === name.toLowerCase());
  return choice ? { mode: choice.mode, body: choice.body } : { mode: "default", body: null };
}

/** One line for a machine's skills: its dot and words. `connected` is whether the machine is connected now. */
export function syncLine(sync: MachineSkillSync, connected: boolean): { tone: StatusTone; label: string } {
  switch (sync.state) {
    case "unsupported":
      return { tone: "muted", label: "Runs a version from before skill sync: update it" };
    case "never":
      return { tone: "muted", label: connected ? "Not synced yet" : "Syncs when it connects" };
    case "syncing":
      return { tone: "muted", label: "Syncing…" };
    case "failed":
      return { tone: "danger", label: sync.error ?? "The last sync failed" };
    case "synced": {
      const differ = skillsThatDiffer(sync).length;
      return differ > 0
        ? { tone: "warning", label: `${differ} ${differ === 1 ? "differs" : "differ"}: changed on the machine` }
        : { tone: "success", label: "Up to date" };
    }
  }
}

/** The Fleet card's words ("Skills: up to date", "Skills: 2 differ"); null before the first sync, or never. */
export function fleetSkillsLine(sync: MachineSkillSync | undefined): { tone: StatusTone; label: string } | null {
  if (!sync) return null;
  if (sync.state === "failed") return { tone: "danger", label: "Skills: the last sync failed" };
  if (sync.state !== "synced") return null;
  const differ = skillsThatDiffer(sync).length;
  return differ > 0
    ? { tone: "warning", label: `Skills: ${differ} ${differ === 1 ? "differs" : "differ"}` }
    : { tone: "success", label: "Skills: up to date" };
}

/** The skills a machine reported as changed there, with the agent apps each is changed in. */
export function differing(sync: MachineSkillSync): Array<{ name: string; where: string[] }> {
  return skillsThatDiffer(sync).map((name) => ({
    name,
    where: sync.harnesses.filter((h) => h.differs.includes(name)).map((h) => h.path),
  }));
}
