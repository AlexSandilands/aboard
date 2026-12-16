import type { Machine, Project, ProjectOnMachine } from "@repo/contracts";
import { useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { useFleet } from "~/state/fleet";
import { useUpdateProject } from "~/state/mutations";
import { SettingsRow } from "./settingsLayout";

const NO_MACHINES: Machine[] = [];

/** The name of the machine a project's folder is on; null once that machine is removed from the board. */
export const onMachineName = (onMachine: ProjectOnMachine, machines: readonly Pick<Machine, "id" | "name">[]) =>
  machines.find((m) => m.id === onMachine.machineId)?.name ?? null;

/**
 * On a board in the cloud, a project with no repository is keyed by a folder on one machine
 * (docs/features/cortex.md#projects-by-machine-and-folder): which, and where its tasks run. Change points it at a
 * folder on that machine or another, as when the machine was removed; a project with neither key (moved from a computer
 * none of whose runners was one of the board's machines) chooses one.
 */
export function ProjectOnMachineRow({ project, onMachine }: { project: Project; onMachine: ProjectOnMachine | null }) {
  const machines = useFleet().data?.machines ?? NO_MACHINES;
  const updateProject = useUpdateProject();
  const [editing, setEditing] = useState(false);
  const name = onMachine ? onMachineName(onMachine, machines) : null;
  const [machineId, setMachineId] = useState("");
  const [folder, setFolder] = useState("");
  // Filled as the form opens, not at mount: the machines may not have loaded then, and a cancelled draft isn't kept.
  const openEdit = () => {
    setMachineId(onMachine && name ? onMachine.machineId : (machines[0]?.id ?? ""));
    setFolder(onMachine?.folder ?? "");
    setEditing(true);
  };
  const save = () => {
    const next = { machineId, folder: folder.trim() };
    if (!next.machineId || !next.folder) return;
    if (next.machineId === onMachine?.machineId && next.folder === onMachine.folder) return setEditing(false);
    updateProject.mutate({ id: project.id, onMachine: next }, { onSuccess: () => setEditing(false) });
  };
  return (
    <SettingsRow
      id="project.general.on-machine"
      title="Folder"
      description={
        <span className="flex min-w-0 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-1.5">
            {name ? (
              <Badge variant="outline">On {name}</Badge>
            ) : (
              <Badge variant="warning">{onMachine ? "Machine removed" : "No machine"}</Badge>
            )}
          </span>
          {onMachine ? <span className="font-mono break-all">{onMachine.folder}</span> : null}
          <span>
            {name
              ? `It has no repository, so it is known by this folder on ${name}, and its tasks run there only.`
              : onMachine
                ? "Its machine was removed from the board, so nothing runs for it: choose its folder on another machine."
                : "It has no repository and no folder on a machine, so nothing runs for it and agents can name it only by id: choose the machine its folder is on, or give it a repository."}
          </span>
        </span>
      }
      control={
        editing ? null : (
          <Button size="sm" variant="outline" disabled={machines.length === 0} onClick={openEdit}>
            {onMachine ? "Change" : "Choose"}
          </Button>
        )
      }
    >
      {editing ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Select
            items={machines.map((m) => ({ value: m.id, label: m.name }))}
            value={machineId}
            onValueChange={(id) => id && setMachineId(id)}
          >
            <SelectTrigger size="sm" className="sm:w-44" aria-label="Machine">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {machines.map((m) => (
                <SelectItem key={m.id} value={m.id}>
                  {m.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Input
            aria-label="Folder on the machine"
            size="sm"
            className="min-w-0 flex-1 font-mono"
            placeholder="/home/me/notes"
            value={folder}
            onChange={(event) => setFolder(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") save();
              if (event.key === "Escape") setEditing(false);
            }}
          />
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={!machineId || !folder.trim() || updateProject.isPending} onClick={save}>
              Save
            </Button>
          </div>
        </div>
      ) : null}
    </SettingsRow>
  );
}
