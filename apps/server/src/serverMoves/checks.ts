import { linkedAgents, taskLabel, type BoardMoveRefusal, type TaskSummary } from "@repo/contracts";
import type { AppContext } from "../app.ts";
import type { Db } from "../db/database.ts";
import { agentsAtWork } from "../sail/automations/startPlanned.ts";

type MovingBoard = Pick<AppContext, "services"> & { db: Db };

// What stands in the way of a board leaving as the whole server moves (ADR 0043): anything at work for it, here or on a
// machine. A task merely placed on a machine doesn't: the machine keeps no copy of it (ADR 0042), the hold comes along
// in the board's database, and the machine follows the server to its new address. Asked before the move starts, and
// again as each board is archived to leave.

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

/** Why the board of `ctx` can't leave now; empty when it can. */
export function moveRefusals(ctx: MovingBoard, { now = new Date() }: { now?: Date } = {}): BoardMoveRefusal[] {
  const refusals: BoardMoveRefusal[] = [];
  const atWork = running(ctx, now);
  if (atWork.length > 0) {
    refusals.push({
      kind: "running",
      message: "Agents are at work for this board. Stop them, or wait for them to finish, then move it.",
      items: atWork,
    });
  }
  return refusals;
}

/** One sentence for a refusal thrown as an error. */
export const refusalText = (refusals: readonly BoardMoveRefusal[]): string =>
  refusals.map((r) => `${r.message} ${r.items.join("; ")}.`).join(" ");
