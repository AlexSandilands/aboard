import { RUN_HERE, type Machine, type Project } from "@repo/contracts";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { SETTINGS_TEXT_WIDTH, SettingsRow } from "~/components/settings/settingsLayout";
import { machineUsable, runOnGroups, runOnOptions } from "~/components/task/runOn.logic";
import { useRunOnSetUp } from "~/components/task/RunOnSetUp";
import { cn } from "~/lib/utils";
import { useMachines, useProjectCheckouts } from "~/state/machines";
import { useUpdateProject } from "~/state/mutations";

const HERE = RUN_HERE;
const NO_MACHINES: Machine[] = [];

/**
 * Project settings › Runs on: the machine its tasks run on unless a task picks another
 * (docs/features/remote-machines.md#choosing-the-machine). Only once a machine is connected and the project has a
 * folder, a repository a machine can clone. Machines sit under Ready, Needs setting up and Can't be reached, as in the
 * task's own menu; one under Needs setting up opens Set up, and is chosen once its folder is set.
 */
export function ProjectRunOnRow({ project }: { project: Project }) {
  const machines = useMachines().data?.machines ?? NO_MACHINES;
  const updateProject = useUpdateProject();
  const { checkoutOf, loading } = useProjectCheckouts(
    project.id,
    machines.filter(machineUsable).map((m) => m.id),
  );
  const known = machines.some((m) => m.id === project.runOn);
  const value = known && project.runOn ? project.runOn : HERE;
  // The project default is the project's own choice, so it isn't one of them here.
  const options = runOnOptions(project, machines, checkoutOf, loading).filter((o) => o.value !== null);
  const choose = (next: string) => updateProject.mutate({ id: project.id, runOn: next === HERE ? null : next });
  const setUp = useRunOnSetUp({
    projectId: project.id,
    target: { kind: "project", name: project.title },
    current: options.find((o) => o.value === value)?.label ?? "This machine",
    apply: choose,
  });
  // As the task's own picker: only once a machine could take the project's tasks (canChooseRunOn).
  if (!machines.some(machineUsable) || !project.workspaceRoot) return null;
  const items = options.map((o) => ({ value: o.value ?? HERE, label: o.label }));
  return (
    <SettingsRow
      id="project.general.run-on"
      title="Runs on"
      description="Where this project's tasks run unless a task picks another machine. Tasks that have started stay where they are."
      control={
        <>
          <Select
            items={items}
            value={value}
            onValueChange={(next) => {
              if (next === null || next === value) return;
              const option = options.find((o) => o.value === next);
              if (option && setUp.pick(option)) return;
              setUp.chose();
              choose(next);
            }}
          >
            <SelectTrigger size="sm" className={SETTINGS_TEXT_WIDTH} aria-label="Runs on">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup className="max-w-80">
              {runOnGroups(options).map((group) => (
                <SelectGroup key={group.label ?? "here"}>
                  {group.label ? <SelectGroupLabel>{group.label}</SelectGroupLabel> : null}
                  {group.options.map((option) => (
                    <SelectItem
                      key={option.value ?? HERE}
                      value={option.value ?? HERE}
                      disabled={option.disabled && option.value !== value}
                    >
                      <span className="flex min-w-0 flex-col py-0.5">
                        <span>{option.label}</span>
                        {option.machine ? (
                          <span
                            className={cn(
                              "text-xs break-all",
                              option.needsSetUp ? "text-warning-foreground" : "text-muted-foreground",
                              option.state?.state === "ready" && option.state.folder && "font-mono text-[11px]",
                            )}
                          >
                            {option.detail}
                          </span>
                        ) : null}
                      </span>
                    </SelectItem>
                  ))}
                </SelectGroup>
              ))}
            </SelectPopup>
          </Select>
          {setUp.dialog}
        </>
      }
    />
  );
}
