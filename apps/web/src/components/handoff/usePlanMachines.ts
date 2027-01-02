import type { Machine, Project } from "@repo/contracts";
import { machineUsable } from "~/components/task/runOn.logic";
import { useFleet, useProjectCheckouts, useProjectT3On } from "~/state/fleet";
import { askMachineT3 } from "./machineT3.logic";
import type { PlanMachineFacts } from "./planLaunch.logic";

const NO_MACHINES: Machine[] = [];

/** What decides where a planning session for several of the project's tasks can start. `t3`: in T3 Code too, which each machine is asked about. */
export function usePlanMachineFacts(project: Pick<Project, "id">, t3: boolean): PlanMachineFacts {
  const machines = useFleet().data?.machines ?? NO_MACHINES;
  const { checkoutOf, loading } = useProjectCheckouts(
    project.id,
    machines.filter(machineUsable).map((m) => m.id),
  );
  // Only where the project is: it can't be in the T3 Code of a machine without its folder.
  const asked = t3 ? machines.filter((m) => askMachineT3(m) && checkoutOf(m.id)?.state === "ready") : NO_MACHINES;
  const inT3 = useProjectT3On(project.id, asked);
  return { machines, checkoutOf, loading, t3Of: inT3.t3Of, t3Loading: inT3.loading };
}
