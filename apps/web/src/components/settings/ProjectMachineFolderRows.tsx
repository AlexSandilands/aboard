import type { Machine, Project } from "@repo/contracts";
import { useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { SettingsRow } from "~/components/settings/settingsLayout";
import { CHECKOUT_BADGES, checkoutLine } from "~/components/settings/machines/machines.logic";
import { CheckoutT3Line } from "~/components/settings/machines/CheckoutT3Line";
import { SetUpCheckoutDialog } from "~/components/settings/machines/SetUpCheckoutDialog";
import { machineUsable } from "~/components/task/runOn.logic";
import { useMachineProjects, useMachines } from "~/state/machines";

const NO_MACHINES: Machine[] = [];

/** The project's folder on one machine, from that machine's Projects view; nothing until the machine can say. */
function MachineFolderRow({ project, machine }: { project: Project; machine: Machine }) {
  const projects = useMachineProjects(machine.id);
  const [open, setOpen] = useState(false);
  const view = projects.data?.projects.find((p) => p.projectId === project.id);
  // A board's own runner, an older one or a project with no repository: nothing to choose here.
  if (!view || projects.data?.blocked || view.state === "unknown") return null;
  const line = checkoutLine(view, machine.name);
  const badge = CHECKOUT_BADGES[view.state];
  const cloning = view.clone?.state === "running";
  return (
    <SettingsRow
      id={`project.general.machine-folder.${machine.id}`}
      title={`Folder on ${machine.name}`}
      description={
        <span className="flex min-w-0 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-1.5">
            {cloning ? <Badge variant="info">Cloning</Badge> : <Badge variant={badge.tone}>{badge.label}</Badge>}
          </span>
          {line.text ? (
            <span className={view.state === "ready" && !cloning ? "font-mono break-all" : "break-words"}>
              {line.text}
            </span>
          ) : null}
          <CheckoutT3Line machine={machine} view={view} />
        </span>
      }
      control={
        line.action ? (
          <Button
            size="xs"
            variant={view.state === "not-set-up" ? "default" : "outline"}
            disabled={machine.connection !== "connected"}
            onClick={() => setOpen(true)}
          >
            {line.action}
          </Button>
        ) : null
      }
    >
      {open ? <SetUpCheckoutDialog machine={machine} view={view} onClose={() => setOpen(false)} /> : null}
    </SettingsRow>
  );
}

/**
 * Project settings: the project's folder on each connected machine (docs/features/remote-machines.md#projects-on-a-machine),
 * with the same Set up as the machine's card. Only for a project with a folder here, which is one a machine can run.
 */
export function ProjectMachineFolderRows({ project }: { project: Project }) {
  const machines = useMachines().data?.machines ?? NO_MACHINES;
  if (!project.workspaceRoot) return null;
  return (
    <>
      {machines.filter(machineUsable).map((machine) => (
        <MachineFolderRow key={machine.id} project={project} machine={machine} />
      ))}
    </>
  );
}
