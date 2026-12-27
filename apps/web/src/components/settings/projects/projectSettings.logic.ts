import { isPickedByBoard, type BoardList, type Project } from "@repo/contracts";
import { runsOnMachines } from "~/components/task/runOn.logic";
import { canMoveProject } from "./moveProject.logic";

type ProjectKeys = Pick<Project, "workspaceRoot" | "repository"> & Partial<Pick<Project, "onMachine" | "runOn">>;

/** Which of the settings only some projects have this one has: the Projects page shows them, and search offers them, by it. */
export interface ProjectSettings {
  /** The machine and folder it is known by, or the choice of one while it has neither key. */
  onMachine: boolean;
  repository: boolean;
  /** Its branches are its repository's, so without one there is none to pick. */
  targetBranch: boolean;
  /** Any machine can have it, so its folder on each is set here; one known by a folder runs on that machine only. */
  placed: boolean;
  runOn: boolean;
  checks: boolean;
  move: boolean;
}

export function projectSettings(
  project: ProjectKeys,
  {
    general,
    machines,
    boards,
  }: {
    /** Whether it is the board's General project. */
    general: boolean;
    /** How many machines have joined. */
    machines: number;
    boards: Pick<BoardList, "canManage"> | undefined;
  },
): ProjectSettings {
  const placed = runsOnMachines(project) && !project.onMachine;
  return {
    onMachine: !!project.onMachine || (!project.repository && !general),
    // General has none unless it was given one, which can still be changed or taken off.
    repository: !general || !!project.repository,
    targetBranch: !!project.repository,
    placed,
    // With one machine there is nothing to choose between, but Any machine or a list saved before may leave that one out.
    runOn: placed && (machines > 1 || isPickedByBoard(project.runOn)),
    checks: !!project.repository || !!project.onMachine,
    move: canMoveProject(boards, general),
  };
}
