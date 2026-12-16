import { ANY_MACHINE, RUN_HERE, type Machine, type Project } from "@repo/contracts";
import { Menu, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SelectButton } from "~/components/ui/select";
import { SETTINGS_TEXT_WIDTH, SettingsRow } from "~/components/settings/settingsLayout";
import { RunOnItems, useMachineWaits } from "~/components/task/RunOn";
import { machineUsable, runOnOptions, runsOnMachines, type RunOnOption } from "~/components/task/runOn.logic";
import { useRunOnSetUp } from "~/components/task/RunOnSetUp";
import { useFleet, useProjectCheckouts } from "~/state/fleet";
import { useUpdateProject } from "~/state/mutations";
import { useInCloud } from "~/state/queries";

const HERE = RUN_HERE;
const NO_MACHINES: Machine[] = [];

/**
 * Project settings › Runs on: the machine its tasks run on unless a task picks another
 * (docs/features/fleet.md#choosing-the-machine). Only once a machine is connected and the project has a
 * folder, a repository a machine can clone. Machines sit under Ready, Needs setting up and Can't be reached, as in the
 * task's own menu; one under Needs setting up opens Set up, and is chosen once its folder is set.
 */
export function ProjectRunOnRow({ project }: { project: Project }) {
  const machines = useFleet().data?.machines ?? NO_MACHINES;
  const updateProject = useUpdateProject();
  const inCloud = useInCloud();
  const { checkoutOf, loading } = useProjectCheckouts(
    project.id,
    machines.filter(machineUsable).map((m) => m.id),
  );
  const known = machines.some((m) => m.id === project.runOn);
  const value = inCloud && project.runOn === ANY_MACHINE ? ANY_MACHINE : known && project.runOn ? project.runOn : HERE;
  // The project default is the project's own choice, so it isn't one of them here.
  const options = runOnOptions(project, machines, checkoutOf, loading, inCloud, useMachineWaits(project.id)).filter(
    (o) => o.value !== null,
  );
  const choose = (next: string) => updateProject.mutate({ id: project.id, runOn: next === HERE ? null : next });
  const setUp = useRunOnSetUp({
    projectId: project.id,
    target: { kind: "project", name: project.title },
    current: options.find((o) => o.value === value)?.label ?? "This machine",
    apply: choose,
  });
  // A folder on a machine is worked on there only: nothing to choose (cortex.md#projects-by-machine-and-folder).
  if (inCloud && project.onMachine) {
    const name = machines.find((m) => m.id === project.onMachine!.machineId)?.name;
    return (
      <SettingsRow
        id="project.general.run-on"
        title="Runs on"
        description={
          name
            ? `${name}, where its folder is. Its tasks and its automations run there only.`
            : "Nowhere until its folder is on a machine of this board."
        }
      />
    );
  }
  // As the task's own picker: only once a machine could take the project's tasks (canChooseRunOn).
  if (!(inCloud ? machines.length > 0 : machines.some(machineUsable)) || !runsOnMachines(project, inCloud)) return null;
  const onPick = (option: RunOnOption) => {
    const next = option.value ?? HERE;
    // Picked again, the current machine still cancels a choice waiting for a clone here.
    if (next === value) return setUp.chose();
    if (setUp.pick(option)) return;
    setUp.chose();
    choose(next);
  };
  return (
    <SettingsRow
      id="project.general.run-on"
      title="Runs on"
      description={
        inCloud
          ? "Where this project's tasks run unless an epic or a task picks another, and its automations unless Sail picks another for them. On Any machine, the board picks a ready machine with room as each task or run starts. Tasks that have started stay where they are."
          : "Where this project's tasks run unless a task picks another machine. Tasks that have started stay where they are."
      }
      control={
        <>
          <Menu>
            <MenuTrigger render={<SelectButton size="sm" className={SETTINGS_TEXT_WIDTH} aria-label="Runs on" />}>
              {options.find((o) => o.value === value)?.label ?? "This machine"}
            </MenuTrigger>
            <MenuPopup align="end" className="max-w-80 min-w-64">
              <RunOnItems options={options} value={value} onPick={onPick} label="Runs on" />
            </MenuPopup>
          </Menu>
          {setUp.dialog}
        </>
      }
    />
  );
}
