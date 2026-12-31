import { STATUS_LABELS, taskLabel, type TaskStatus } from "@repo/contracts";
import { boardUrl, taskResultText } from "../../mcp/shared.ts";
import type { CommandOn } from "../types.ts";

/** A task as a command that changed it gives it back. */
export interface TaskBrief {
  id: string;
  /** `#42`. */
  number: string;
  title: string;
  status: TaskStatus;
  progress: { done: number; total: number };
  /** Its page, for a browser. */
  url: string;
}

export function brief({ services, ctx }: Pick<CommandOn, "services" | "ctx">, id: string): TaskBrief {
  const task = services.tasks.summary(id);
  const { title, status, progress } = task;
  const number = taskLabel(task);
  return { id, number, title, status, progress, url: taskUrl(ctx, number) };
}

export const taskUrl = (ctx: CommandOn["ctx"], number: string): string =>
  `${boardUrl(ctx)}/?task=${encodeURIComponent(number.slice(1))}`;

/** `#42 Dark mode: In Progress, 3 of 8 steps done.` */
export const briefLine = ({ number, title, status, progress: { done, total } }: TaskBrief): string =>
  `${number} ${title}: ${STATUS_LABELS[status]}${total > 0 ? `, ${done} of ${total} steps done` : ""}.`;

/**
 * What a command that changed a task answers: what it did, then the task. A tool's says what is to be done next as well,
 * which names tools.
 */
export const changedText = (
  on: CommandOn,
  task: TaskBrief,
  headline: string,
  hints: Omit<Parameters<typeof taskResultText>[3] & object, "passedOn"> = {},
): string =>
  on.over === "mcp"
    ? taskResultText(on.ctx, task.id, headline, { ...hints, passedOn: on.passedOn })
    : `${headline}\n${briefLine(task)}`;
