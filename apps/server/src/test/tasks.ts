import type { Services } from "../services/types.ts";
import { asOwner } from "./signIn.ts";

/** A task the owner made, so Cortex's approval gate lets Sail start it. */
export const ownersTask = (s: Services, ...args: Parameters<Services["tasks"]["create"]>) =>
  asOwner(() => s.tasks.create(...args));

/** A project known by its repository, whose tasks run on `machineId`. */
export function projectOnMachine(s: Services, machineId: string, title: string, repository: string) {
  const made = s.projects.create({ title, repository });
  asOwner(() => s.projects.update(made.id, { runOn: machineId }));
  return s.projects.get(made.id);
}
