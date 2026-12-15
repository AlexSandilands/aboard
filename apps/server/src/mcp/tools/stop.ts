import { taskLabel } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { inCloud, isConnector, run, taskField, textResult, type ToolRegistrar } from "../shared.ts";

/**
 * stop_task: the user asks the app they talk to to stop a task that is running (docs/features/cortex.md#stopping-a-task).
 * Only for the connector's credential: a coding agent stops its own work by itself, and never another's.
 */
export const registerStopTools: ToolRegistrar = (server, { services, ctx, actor }) => {
  if (!inCloud(ctx) || !isConnector()) return;
  server.registerTool(
    "stop_task",
    {
      title: "Stop what is working on a task",
      description:
        "Stop the agents working on a task, on the machine that holds it, when the user asks you to: it ends Sail's " +
        "runs and the agent sessions in the worktrees made for the task, and interrupts its T3 Code thread, which can " +
        "be resumed later. The branch and files stay, uncommitted changes included, and sessions the user started " +
        "themselves are left alone. Sail is turned off for the task first, so it doesn't start again; the user turns it " +
        "back on with update_task(sail). The result says what was stopped, what was left running and where the work " +
        "is. Tell the user that in a sentence or two.",
      inputSchema: { task: taskField },
    },
    (args) =>
      run(async () => {
        const id = services.tasks.resolveId(args.task);
        const task = services.tasks.summary(id);
        const label = taskLabel(task);
        // First, so Sail can't start it again between the stop and the user's next word.
        const sailWasOff = task.sail === false;
        if (!sailWasOff) services.tasks.update(id, { sail: false }, actor());
        const sail = sailWasOff
          ? `Sail was already off for ${label}.`
          : `Sail is now off for ${label}, so it won't start again by itself.`;

        const hold = services.holds.get(id);
        if (!hold) return textResult(`Nothing is running ${label} ${task.title}: no machine holds it. ${sail}`);
        const machine = services.fleet.get(hold.machineId).name;
        let stopped: string[];
        let left: string[];
        try {
          ({ stopped, left } = await ctx.integrations.stopTask(id, `stopped by ${actor()}`));
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          return {
            content: [{ type: "text" as const, text: `${error.message.replace(/[.\s]+$/, "")}. ${sail}` }],
            isError: true,
          };
        }
        const where = hold.branch
          ? `Its work stays on ${machine}, on the branch ${hold.branch}, uncommitted changes included.`
          : `Its work stays on ${machine}, in the worktrees made for it, uncommitted changes included.`;
        const lines = [
          stopped.length > 0
            ? `Stopped on ${machine} for ${label} ${task.title}: ${stopped.join("; ")}.`
            : `Nothing was running ${label} ${task.title} on ${machine}.`,
          ...(left.length > 0 ? [`Left running: ${left.join("; ")}.`] : []),
          sail,
          where,
        ];
        return textResult(lines.join(" "));
      }),
  );
};
