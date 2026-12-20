import type { Machine } from "@repo/contracts";
import { useSkillSync } from "~/state/skills";
import { fleetSkillsLine } from "../agents/skills.logic";
import { SettingsLink, StatusDot } from "../shell/settingsLayout";

/** The machine card's word on the board's skills there ("Skills: up to date", "Skills: 2 differ"). */
export function SkillsLine({ machine }: { machine: Machine }) {
  const sync = useSkillSync().data?.find((s) => s.machineId === machine.id);
  const line = fleetSkillsLine(sync);
  if (!line) return null;
  return (
    <p className="flex items-center gap-1.5 text-xs">
      <StatusDot tone={line.tone} label={line.label} />
      {line.label}
      <span className="text-muted-foreground">
        · <SettingsLink to={`agents.skills.machine-${machine.id}`}>Agents → Skills</SettingsLink>
      </span>
    </p>
  );
}
