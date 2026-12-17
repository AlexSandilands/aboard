import type { BoardSkill, CustomAutomation, MachineSkillSync } from "@repo/contracts";
import type { MachineFilter } from "~/components/machines/machinePicker.logic";

// Exporting an automation whose agent names a skill the board doesn't hold: the skill is read from a machine that has
// it, which the share dialog asks for (docs/features/sail.md#sharing-automations).

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The skill the automation's agent names that isn't one of the board's; null when there is none to look for. */
export function skillToRead(custom: CustomAutomation, library: readonly BoardSkill[] | undefined): string | null {
  const name = custom.action.kind === "agent" ? custom.action.skill : undefined;
  if (!name || !library || library.some((s) => same(s.name, name))) return null;
  return name;
}

/** Why a machine can't give the skill, as its last sync said; a machine not synced yet may still have it. */
export function skillReaders(syncs: readonly MachineSkillSync[] | undefined, name: string): MachineFilter {
  return (machine) => {
    const sync = syncs?.find((s) => s.machineId === machine.id);
    if (!sync) return null;
    if (sync.state === "unsupported") return "Can't read its skills: update it";
    if (sync.state === "synced" && !sync.others.some((s) => same(s.name, name))) return `No skill called ${name}`;
    return null;
  };
}
