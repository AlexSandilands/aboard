import {
  ANY_MACHINE,
  SAIL_ORCHESTRATE,
  customAutomationKey,
  type CustomAutomation,
  type SailAutomation,
  type SailMachine,
} from "@repo/contracts";
import { DetailSection } from "~/components/settings/agents/SplitCard";
import { SETTINGS_TEXT_WIDTH, SettingsRow } from "~/components/settings/shell/settingsLayout";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { Button } from "~/components/ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { useBoard } from "~/state/queries";
import { useSailMachines, useSailPlaces, useSetAutomationMachine, useSetOrchestrateMachine } from "~/state/sailFleet";
import { placeLine, placesInfo, placesOf, PROJECTS_MACHINE } from "./places.logic";
import { whereScopes } from "./where.logic";

const NO_MACHINES: SailMachine[] = [];

/** A machine, Any machine, or the project's own: what a schedule and Orchestrate let the owner pick. */
function MachineSelect({
  label,
  follow,
  value,
  disabled,
  onChange,
}: {
  label: string;
  /** What following the project is called here. */
  follow: string;
  value: string | null;
  disabled: boolean;
  onChange: (machineId: string | null) => void;
}) {
  const machines = useSailMachines().data ?? NO_MACHINES;
  // One removed since counts as no choice.
  const known = value === ANY_MACHINE || machines.some((m) => m.id === value);
  const current = value && known ? value : PROJECTS_MACHINE;
  const options = [
    { value: PROJECTS_MACHINE, label: follow },
    { value: ANY_MACHINE, label: "Any machine" },
    ...machines.map((m) => ({ value: m.id, label: m.name })),
  ];
  return (
    <Select
      items={options}
      value={current}
      onValueChange={(next) => {
        if (next !== null && next !== current) onChange(next === PROJECTS_MACHINE ? null : next);
      }}
    >
      <SelectTrigger size="sm" className={SETTINGS_TEXT_WIDTH} aria-label={label} disabled={disabled}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/**
 * Which machine an automation runs on, project by project, what it waits for and its next run
 * (docs/features/cortex.md#work-without-a-task). Nothing for an automation that only ever acts on tasks.
 */
export function PlacesSection({
  automation,
  custom,
}: {
  automation: SailAutomation;
  custom: CustomAutomation | undefined;
}) {
  const info = placesInfo(automation.key, custom);
  const places = useSailPlaces(info !== null);
  const board = useBoard().data;
  const openSettings = useOpenSettings();
  const setPick = useSetOrchestrateMachine();
  if (info === null) return null;
  const folderProjects = new Set((board?.projects ?? []).filter((p) => p.onMachine).map((p) => p.id));
  const rows = placesOf(places.data ?? [], automation.key, whereScopes(board, false)?.projects ?? [], folderProjects);
  const scheduled = custom?.trigger.kind === "schedule";
  return (
    <DetailSection title="Runs on">
      {scheduled ? <ScheduleMachine custom={custom} /> : null}
      {rows.map(({ place, title, pickable }) => {
        const line = placeLine(place, custom);
        return (
          <SettingsRow
            key={place.projectId}
            title={title}
            description={
              <span className={line.tone === "warning" ? "text-warning-foreground" : undefined}>{line.text}</span>
            }
            control={
              !pickable ? undefined : automation.key === SAIL_ORCHESTRATE ? (
                <MachineSelect
                  label={`Orchestrate in ${title} runs on`}
                  follow="Project's machine"
                  value={place.picked}
                  disabled={setPick.isPending}
                  onChange={(machineId) => setPick.mutate({ projectId: place.projectId, machineId })}
                />
              ) : place.machineId === null && !place.any ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => openSettings("project.general.run-on", { project: place.projectId, highlight: true })}
                >
                  Choose
                </Button>
              ) : undefined
            }
          />
        );
      })}
      <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">{places.error ? places.error.message : info}</p>
    </DetailSection>
  );
}

function ScheduleMachine({ custom }: { custom: CustomAutomation }) {
  const setMachine = useSetAutomationMachine(custom.id);
  return (
    <SettingsRow
      id={`sail.automations.${customAutomationKey(custom.id)}.runs-on`}
      title="Machine"
      description="For every project it is on in."
      control={
        <MachineSelect
          label="Runs on"
          follow="Each project's machine"
          value={custom.machineId ?? null}
          disabled={setMachine.isPending}
          onChange={(machineId) => setMachine.mutate(machineId)}
        />
      }
    />
  );
}
