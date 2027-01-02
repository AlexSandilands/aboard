import { machineT3Unavailable, type Project } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { FleetIntegration } from "./index.ts";

// What a connected machine needs to start a thread or session, asked before anything is sent or handed over: for one
// task (launchOn.ts), and for a planning session of several (planningLaunch.ts).

/** What starts: a thread in the machine's T3 Code, or a CLI session in a detached tmux session there. */
export type LaunchKind = "t3" | "session";

type NamedMachine = { id: string; name: string };

/** Throws when the project's folder on `machine` is known not to be there. */
export function assertFolderThere(
  fleet: Pick<FleetIntegration, "checkouts">,
  project: Pick<Project, "id" | "title" | "workspaceRoot" | "repository">,
  machine: NamedMachine,
): void {
  // Only what the machine reported: one not heard from yet is left to refuse the start itself.
  const checkout =
    project.workspaceRoot || project.repository
      ? fleet.checkouts(machine.id)?.find((c) => c.projectId === project.id)
      : undefined;
  const projects = "Settings › Projects";
  if (checkout?.state === "not-set-up") {
    throw new AppError(
      "CONFLICT",
      `${project.title} isn't set up on ${machine.name}: choose its folder there under ${projects}`,
    );
  }
  if (checkout?.state === "missing") {
    throw new AppError(
      "CONFLICT",
      `${project.title}'s folder on ${machine.name} is gone: choose it again under ${projects}`,
    );
  }
}

/** Throws when `machine`, which is connected, can't start this kind: its T3 Code, or a version too old for it. */
export function assertStarts(
  fleet: Pick<FleetIntegration, "machine" | "can">,
  machine: NamedMachine,
  kind: LaunchKind,
): void {
  if (kind === "t3") {
    const t3 = machineT3Unavailable(machine.name, fleet.machine(machine.id)?.t3);
    if (t3) throw new AppError("CONFLICT", t3);
  } else if (fleet.can(machine.id, "detachedSessions") === false) {
    // The machine starts the session by itself (detachedSessions.ts).
    throw new AppError(
      "CONFLICT",
      `${machine.name} runs a version that can't start a session by itself; update it first`,
    );
  }
}
