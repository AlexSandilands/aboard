import { AppError } from "../../errors.ts";
import { ANY_MACHINE, taskLabel, type Project } from "@repo/contracts";
import { statusLabel } from "../format.ts";
import { waitOf } from "../machines.ts";
import {
  callerMachine,
  findProject,
  hasProjectRef,
  inCloud,
  projectFields,
  run,
  textResult,
  type ToolRegistrar,
} from "../shared.ts";

/** list_machines: the connected machines and whether each can take work now (docs/features/mcp.md#machines). */
export const registerMachineTools: ToolRegistrar = (server, tc) => {
  const { services, ctx } = tc;
  server.registerTool(
    "list_machines",
    {
      title: "List the machines tasks can run on",
      description:
        "List the machines connected to the board: whether each is online and ready to start tasks, and if not, why " +
        "(offline, needs an update, the project isn't set up there, no agent signed in), with the user's note on it. " +
        "Pass workspacePath, repository or projectId to check them for that project and see its default machine. Use " +
        "it to answer the user about their machines, or to ask them where a task should run; the choice is theirs, " +
        "so never pick a machine from this list yourself. Ready says nothing of how busy a machine is: it starts " +
        "its tasks as it has room.",
      inputSchema: { ...projectFields },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(() => {
        /**
         * What the machine is busy with: the runs it last said it has going (an agent, a Sail run, a review), and the
         * board's tasks it holds. What runs on a machine that is offline isn't known; the tasks it holds still are.
         */
        const workOn = (machine: { id: string; connection: string; runsInFlight: number | null }): string => {
          const held = services.holds
            .forMachine(machine.id)
            .map(({ taskId }) => services.tasks.summary(taskId))
            .map((task) => `${taskLabel(task)} ${task.title} (${statusLabel(task.status)})`);
          const runs = machine.runsInFlight;
          const busy =
            machine.connection !== "connected"
              ? "what runs there is unknown"
              : runs === null
                ? "how busy it is isn't known yet"
                : runs === 0
                  ? "nothing running"
                  : `${runs} running`;
          return `${busy}; ${held.length > 0 ? `holds ${held.join(", ")}` : "holds no task"}`;
        };
        if (ctx.config.role === "runner") {
          throw new AppError(
            "CONFLICT",
            "The board knows its machines, and it can't be reached from this one right now. Try again once it is back.",
          );
        }
        const project: Project | null = hasProjectRef(args) ? findProject(services, args, callerMachine(tc)) : null;
        if (hasProjectRef(args) && !project) return textResult("The board has no such project yet.");
        const machines = ctx.integrations.fleet.list().machines;
        if (machines.length === 0) {
          return textResult(
            inCloud(ctx)
              ? "No machine is connected, and this board runs in the cloud, so nothing can run a task yet. The user connects one in Settings, Fleet."
              : "No machine is connected: every task runs on the board's own computer. The user connects machines in Settings, Fleet.",
          );
        }
        const lines = machines.map((machine) => {
          const online = machine.connection === "connected" ? "online" : "offline";
          const wait = waitOf(ctx, machine.id, project);
          const ready = wait === null ? "ready" : `not ready: ${wait}`;
          const marks = project?.runOn === machine.id ? " (the project's default)" : "";
          return (
            `- ${machine.name}${marks}: ${online}, ${ready}; ${workOn(machine)}` +
            (machine.note ? `. Note: ${machine.note}` : "")
          );
        });
        const heading = project ? `Machines for ${project.title}` : "Machines";
        const own = inCloud(ctx) ? [] : ["- here: the board's own computer, where a task with no machine runs"];
        const none =
          !project || !inCloud(ctx)
            ? []
            : project.runOn === ANY_MACHINE
              ? [
                  "The project's tasks run on Any machine: the board picks a ready machine with room as each one starts.",
                ]
              : !project.runOn
                ? ["The project has no default machine."]
                : [];
        return textResult([`${heading}:`, ...lines, ...own, ...none].join("\n"));
      }),
  );
};
