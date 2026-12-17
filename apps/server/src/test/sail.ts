import type { WorkMachine } from "../integrations/fleet/workWait.ts";
import type { Services } from "../services/types.ts";
import { cloudPlacement } from "../sail/placement.ts";

/** Cortex's placement with every run, of a task's automation or work without one, sent to `to`. */
export function placementTo(services: () => Services, to: WorkMachine) {
  return cloudPlacement(() => true, { services, workMachine: () => to, taskWorkMachine: () => to });
}
