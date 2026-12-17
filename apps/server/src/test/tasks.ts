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

/**
 * Hands a task to a machine as Cortex does: the owner approves it and a machine (a new "engine", unless given) holds it.
 * A local review then runs on that machine, Cortex keeping no folder of its own.
 */
export function holdOnMachine(s: Services, taskId: string, machineId?: string): string {
  const held =
    machineId ??
    s.fleet.add({
      instanceId: crypto.randomUUID(),
      name: "engine",
      routes: [{ kind: "socket", deviceId: "device-engine" }],
    }).id;
  asOwner(() => s.approvals.approve(taskId, s.tasks.summary(taskId).gate?.version ?? ""));
  s.holds.place(taskId, held, "user");
  return held;
}
