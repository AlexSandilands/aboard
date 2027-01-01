import {
  SAIL_ORCHESTRATE,
  customAutomationKey,
  type CustomAutomation,
  type Machine,
  type Project,
  type SailAutomation,
  type SailMachine,
} from "@repo/contracts";
import { useState } from "react";
import { DetailSection } from "~/components/settings/agents/SplitCard";
import { SETTINGS_TEXT_WIDTH, SettingsRow } from "~/components/settings/shell/settingsLayout";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { Button } from "~/components/ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { useMachineWaits } from "~/components/task/RunOn";
import { machineUsable, runOnOptions } from "~/components/task/runOn.logic";
import { useSeveralMachines } from "~/components/task/SeveralMachinesDialog";
import { useFleet, useProjectCheckouts } from "~/state/fleet";
import { useBoard } from "~/state/queries";
import { useSailMachines, useSailPlaces, useSetAutomationMachine, useSetOrchestrateMachine } from "~/state/sailFleet";
import { CHOOSE_SEVERAL, machineChoices, placeLine, placesInfo, placesOf, PROJECTS_MACHINE } from "./places.logic";
import { whereScopes } from "./where.logic";

const NO_MACHINES: SailMachine[] = [];
const NO_FLEET: Machine[] = [];

/** A machine, Any machine, several, or the project's own: what a schedule and Orchestrate let the owner pick. */
function MachineSelect({
  label,
  follow,
  value,
  project,
  onChange,
}: {
  label: string;
  /** What following the project is called here. */
  follow: string;
  value: string | null;
  /** The one project the pick is for; absent for one that holds in every project. */
  project?: Project | undefined;
  onChange: (machineId: string | null) => void;
}) {
  const machines = useSailMachines().data ?? NO_MACHINES;
  const { current, options } = machineChoices(value, machines, follow);
  const several = useSeveralForWork({ value, project, onSave: onChange });
  return (
    <>
      <Select
        items={options}
        value={current}
        onValueChange={(next) => {
          if (next === CHOOSE_SEVERAL) several.open();
          else if (next !== null && next !== current) onChange(next === PROJECTS_MACHINE ? null : next);
        }}
      >
        <SelectTrigger
          size="sm"
          className={SETTINGS_TEXT_WIDTH}
          aria-label={label}
          title={options.find((option) => option.value === current)?.title}
        >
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
      {several.dialog}
    </>
  );
}

/** The chooser of several machines for an automation's runs. Where the project is on each is read once it is opened. */
function useSeveralForWork({
  value,
  project,
  onSave,
}: {
  value: string | null;
  project: Project | undefined;
  onSave: (machineId: string) => void;
}) {
  const [opened, setOpened] = useState(false);
  const machines = useFleet().data?.machines ?? NO_FLEET;
  const usable = machines.filter(machineUsable).map((m) => m.id);
  const { checkoutOf, loading } = useProjectCheckouts(project?.id, usable, opened);
  // For every project alike, only what holds in all of them is said of a machine, as for an epic's tasks.
  const scope = { value, epic: !project };
  const options = runOnOptions(project, machines, checkoutOf, loading, useMachineWaits(project?.id), scope);
  const { open, dialog } = useSeveralMachines({ options, value, machines, what: "a run", unsetUp: true, onSave });
  return {
    open: () => {
      setOpened(true);
      open();
    },
    dialog,
  };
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
  // A custom automation's line stays under its rows; a built-in one's is behind the heading's info button, so with no
  // rows there is nothing to show.
  const line = places.error ? places.error.message : custom ? info : null;
  if (rows.length === 0 && !scheduled && !line) return null;
  return (
    <DetailSection title="Runs on" info={custom ? undefined : info}>
      {scheduled ? <ScheduleMachine custom={custom} /> : null}
      {rows.map(({ place, title, pickable }) => {
        const runsOn = placeLine(place, custom);
        return (
          <SettingsRow
            key={place.projectId}
            title={title}
            description={
              <span className={runsOn.tone === "warning" ? "text-warning-foreground" : undefined}>{runsOn.text}</span>
            }
            control={
              !pickable ? undefined : automation.key === SAIL_ORCHESTRATE ? (
                <MachineSelect
                  label={`Orchestrate in ${title} runs on`}
                  follow="Project's machine"
                  value={place.picked}
                  project={board?.projects.find((p) => p.id === place.projectId)}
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
      {line ? <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">{line}</p> : null}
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
          onChange={(machineId) => setMachine.mutate(machineId)}
        />
      }
    />
  );
}
