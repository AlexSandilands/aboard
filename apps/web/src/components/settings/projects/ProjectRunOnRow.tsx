import { isPickedByBoard, RUN_HERE, type Machine, type Project } from "@repo/contracts";
import { Menu, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SelectButton } from "~/components/ui/select";
import { SETTINGS_TEXT_WIDTH, SettingsRow } from "~/components/settings/shell/settingsLayout";
import { RunOnItems, useMachineWaits } from "~/components/task/RunOn";
import { choiceName, machineUsable, runOnOptions, type RunOnOption } from "~/components/task/runOn.logic";
import { useRunOnSetUp } from "~/components/task/RunOnSetUp";
import { useSeveralMachines } from "~/components/task/SeveralMachinesDialog";
import { useFleet, useProjectCheckouts } from "~/state/fleet";
import { useUpdateProject } from "~/state/mutations";

const HERE = RUN_HERE;
const NO_MACHINES: Machine[] = [];

/**
 * Project settings › Runs on: the machine its tasks run on unless a task picks another
 * (docs/features/fleet.md#choosing-the-machine). Shown with more than one machine to choose from, or a choice
 * other than the only one, for a project a machine can clone. Machines sit under Ready, Needs setting up and Can't be reached, as in the
 * task's own menu; one under Needs setting up opens Set up, and is chosen once its folder is set. Several machines…
 * opens its chooser.
 */
export function ProjectRunOnRow({ project }: { project: Project }) {
  const machines = useFleet().data?.machines ?? NO_MACHINES;
  const updateProject = useUpdateProject();
  const { checkoutOf, loading } = useProjectCheckouts(
    project.id,
    machines.filter(machineUsable).map((m) => m.id),
  );
  const known = machines.some((m) => m.id === project.runOn);
  const value = project.runOn && (known || isPickedByBoard(project.runOn)) ? project.runOn : HERE;
  const reads = choiceName(value, machines) ?? "No machine";
  // The project default is the project's own choice, so it isn't one of them here.
  const options = runOnOptions(project, machines, checkoutOf, loading, useMachineWaits(project.id), { value }).filter(
    (o) => o.value !== null,
  );
  const choose = (next: string) => updateProject.mutate({ id: project.id, runOn: next === HERE ? null : next });
  const setUp = useRunOnSetUp({
    projectId: project.id,
    target: { kind: "project", name: project.title },
    current: reads,
    apply: choose,
  });
  const several = useSeveralMachines({
    options,
    value,
    machines,
    what: "a task or run",
    // Said to Set up too, as a clone still under way for this project must not undo it.
    onSave: (runOn) => {
      if (setUp.pick({ value: runOn, needsSetUp: false }, value) === "save") choose(runOn);
    },
  });
  const onPick = (option: RunOnOption) => {
    if (option.several) return several.open();
    if (setUp.pick(option, value) === "save") choose(option.value ?? HERE);
  };
  return (
    <SettingsRow
      id="project.general.run-on"
      title="Runs on"
      info="Where this project's tasks run unless an epic or a task picks another, and its automations unless Sail picks another for them. On Any machine, or on several, the board picks a ready one with room as each task or run starts; a machine whose Takes new work is Only tasks I pick it for is left out of Any machine. Tasks that have started stay where they are."
      control={
        <>
          <Menu>
            <MenuTrigger render={<SelectButton size="sm" className={SETTINGS_TEXT_WIDTH} aria-label="Runs on" />}>
              <span className="truncate">{reads}</span>
            </MenuTrigger>
            <MenuPopup align="end" className="max-w-80 min-w-64">
              <RunOnItems options={options} value={value} onPick={onPick} label="Runs on" />
            </MenuPopup>
          </Menu>
          {setUp.dialog}
          {several.dialog}
        </>
      }
    />
  );
}
