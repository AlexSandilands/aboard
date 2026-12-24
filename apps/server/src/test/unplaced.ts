import { randomUUID } from "node:crypto";
import type { Services } from "../services/types.ts";
import { asOwner } from "./signIn.ts";

/**
 * Leaves a project with no machine, which takes a second one: with a single machine connected, projects run there
 * without anyone choosing (fleet.md#choosing-the-machine). The second is never heard from.
 */
export function leaveUnplaced(services: Pick<Services, "fleet" | "projects">, projectId: string): void {
  if (services.fleet.list().length < 2) {
    services.fleet.add({ instanceId: randomUUID(), name: "spare", routes: [{ kind: "socket", deviceId: "spare" }] });
  }
  asOwner(() => services.projects.update(projectId, { runOn: null }));
}
