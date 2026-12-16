import {
  linkedAgents,
  taskLabel,
  type BoardMoveRefusal,
  type MoveDirection,
  type MoveKind,
  type TaskSummary,
} from "@repo/contracts";
import type { AppContext } from "../app.ts";
import type { Db } from "../db/database.ts";

export type MovingBoard = Pick<AppContext, "services"> & { db: Db };
import { agentsAtWork } from "../sail/automations/startPlanned.ts";
import { sharedRepositories } from "./fit.ts";

// What stands in the way of a board leaving its server (ADR 0037): anything at work for it, a task a machine holds, and,
// moving to Cortex, two projects of one repository. Asked for the preview, and again as the board is archived to leave.

const named = (task: Pick<TaskSummary, "number" | "numberPrefix" | "title">): string =>
  `${taskLabel(task)} ${task.title}`;

/** Agents at work for the board, each with its task and where it runs. */
function running({ services }: Pick<AppContext, "services">, now: Date): string[] {
  const runs = services.sail.status().active;
  const tasks = new Map(services.tasks.summaries().map((task) => [task.id, task]));
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const run of runs) {
    const task = run.taskId ? tasks.get(run.taskId) : undefined;
    const where = run.machine ? `on ${run.machine.name}` : "on this server";
    lines.push(`${task ? named(task) : "Work without a task"}: Sail's ${run.automation}, ${where}`);
    if (task) seen.add(task.id);
  }
  for (const task of tasks.values()) {
    if (seen.has(task.id)) continue;
    for (const link of linkedAgents(task, now.getTime())) {
      const what = link.kind === "t3_thread" ? "a T3 Code thread" : "an agent session";
      const machine = link.ref.machine?.name;
      lines.push(`${named(task)}: ${what}${machine ? ` on ${machine}` : ""}`);
    }
  }
  const counted = runs.length;
  const atWork = agentsAtWork(services, now);
  if (lines.length === 0 && atWork > counted) lines.push(`${atWork} agent${atWork === 1 ? "" : "s"} at work`);
  return lines;
}

/** Tasks a connected machine holds, with the machine. */
export function held({ services, db }: MovingBoard): string[] {
  const rows = db.prepare("SELECT task_id, machine_id FROM task_holds ORDER BY held_at").all() as Array<{
    task_id: string;
    machine_id: string;
  }>;
  if (rows.length === 0) return [];
  const machines = new Map(services.fleet.list().map((machine) => [machine.id, machine.name]));
  const tasks = new Map(services.tasks.summaries().map((task) => [task.id, task]));
  return rows.flatMap((row) => {
    const task = tasks.get(row.task_id);
    return task ? [`${named(task)}: held by ${machines.get(row.machine_id) ?? "a machine that was removed"}`] : [];
  });
}

/**
 * Why the board of `ctx` can't leave now; empty when it can. `origins` gives the repository a project's folder names
 * where the project has none stored, as the move to Cortex fills it in: two clones of one repository share it only then.
 * A migration combines those instead (#399), and has taken held tasks back before it asks.
 */
export function moveRefusals(
  ctx: MovingBoard,
  direction: MoveDirection,
  {
    now = new Date(),
    origins,
    kind = "move",
  }: { now?: Date; origins?: ReadonlyMap<string, string>; kind?: MoveKind } = {},
): BoardMoveRefusal[] {
  const refusals: BoardMoveRefusal[] = [];
  const atWork = running(ctx, now);
  if (atWork.length > 0) {
    refusals.push({
      kind: "running",
      message: "Agents are at work for this board. Stop them, or wait for them to finish, then move it.",
      items: atWork,
    });
  }
  const holds = held(ctx);
  if (holds.length > 0) {
    refusals.push({
      kind: "held",
      message:
        kind === "migration"
          ? "Machines still hold some of its tasks: they were asked to give them back, and haven't yet. Wait for them, or take each one back in its panel, under Runs on, then migrate again."
          : "Machines hold some of its tasks. Take each one back in its panel, under Runs on, then move the board: the machines aren't moved with it.",
      items: holds,
    });
  }
  if (direction === "to-cortex" && kind === "move") {
    const shared = sharedRepositories(
      ctx.services.projects.list({ includeArchived: true }).map((project) => ({
        id: project.id,
        title: project.title,
        repository: project.repository ?? origins?.get(project.id) ?? null,
        archived: project.archivedAt !== null,
      })),
    );
    if (shared.length > 0) {
      refusals.push({
        kind: "shared-repository",
        message:
          "Cortex has one project for each repository, and these projects share one. Combine them first: move the tasks of one into the other, then delete the empty project.",
        items: shared.map(({ repository, projects }) => `${repository}: ${projects.join(", ")}`),
      });
    }
  }
  return refusals;
}

/** One sentence for a refusal thrown as an error. */
export const refusalText = (refusals: readonly BoardMoveRefusal[]): string =>
  refusals.map((r) => `${r.message} ${r.items.join("; ")}.`).join(" ");
