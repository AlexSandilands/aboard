import type { Machine, Project } from "@repo/contracts";
import { useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { SettingsRow } from "~/components/settings/shell/settingsLayout";
import { asSentence, CHECKOUT_BADGES, checkoutLine } from "~/components/settings/fleet/fleet.logic";
import { CheckoutT3Line } from "~/components/settings/fleet/CheckoutT3Line";
import { SetUpCheckoutDialog } from "~/components/settings/fleet/SetUpCheckoutDialog";
import { machineUsable, runsOnMachines } from "~/components/task/runOn.logic";
import { useDismissMachineClone, useFleet, useMachineProjects } from "~/state/fleet";

const NO_MACHINES: Machine[] = [];

/** "As devbox last said, Dec 3": the folder comes from the board's map while the machine can't be asked. */
const lastSaid = (name: string, seenAt: string) =>
  `As ${name} last said, ${new Date(seenAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`;

/** The project's folder on one machine, from that machine's Projects view; nothing until the machine can say. */
function MachineFolderRow({ project, machine }: { project: Project; machine: Machine }) {
  const projects = useMachineProjects(machine.id);
  const dismiss = useDismissMachineClone();
  const [open, setOpen] = useState(false);
  const view = projects.data?.projects.find((p) => p.projectId === project.id);
  // A board's own runner, an older one, one never heard from or a project with no repository: nothing to show here.
  if (!view || view.state === "unknown") return null;
  // While the machine can't be asked, its folder as it last said (the board's map), with nothing to change from here.
  const away = Boolean(projects.data?.blocked) || machine.connection !== "connected";
  const line = checkoutLine(view);
  const badge = CHECKOUT_BADGES[view.state];
  const cloning = view.clone?.state === "running";
  const failed = view.clone?.state === "failed" ? asSentence(view.clone.error ?? "The clone failed") : null;
  const dismissClone = (label: string) => (
    <Button
      size="xs"
      variant="ghost"
      disabled={away || dismiss.isPending}
      onClick={() => dismiss.mutate({ machineId: machine.id, projectId: project.id })}
    >
      {label}
    </Button>
  );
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
          {failed ? <span className="break-words text-destructive-foreground">{failed}</span> : null}
          {view.seenAt ? (
            <span className="text-muted-foreground">{lastSaid(machine.name, view.seenAt)}</span>
          ) : away ? null : (
            <CheckoutT3Line machine={machine} view={view} />
          )}
        </span>
      }
      control={
        cloning ? (
          dismissClone("Cancel")
        ) : line.action ? (
          <span className="flex flex-wrap items-center gap-1.5">
            {failed ? dismissClone("Dismiss") : null}
            <Button
              size="xs"
              variant={view.state === "not-set-up" ? "default" : "outline"}
              disabled={away}
              onClick={() => setOpen(true)}
            >
              {failed ? "Try again…" : line.action}
            </Button>
          </span>
        ) : null
      }
    >
      {open ? <SetUpCheckoutDialog machine={machine} view={view} onClose={() => setOpen(false)} /> : null}
    </SettingsRow>
  );
}

/**
 * Project settings: the project's folder on each connected machine (docs/features/fleet.md#projects-on-a-machine),
 * with Set up, and a clone there while it runs or when it failed. Only for a project a machine can run (runsOnMachines).
 */
export function ProjectMachineFolderRows({ project }: { project: Project }) {
  const machines = useFleet().data?.machines ?? NO_MACHINES;
  // A folder on a machine is chosen in its own row (ProjectOnMachineRow), not set up on each machine.
  if (!runsOnMachines(project) || project.onMachine) return null;
  return (
    <>
      {machines.filter(machineUsable).map((machine) => (
        <MachineFolderRow key={machine.id} project={project} machine={machine} />
      ))}
    </>
  );
}
