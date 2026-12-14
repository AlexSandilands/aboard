import { AppError } from "../../errors.ts";
import type { Project } from "@repo/contracts";
import { waitOf } from "../machines.ts";
import { findProject, hasProjectRef, inCloud, projectFields, run, textResult, type ToolRegistrar } from "../shared.ts";

/** list_machines: the connected machines and whether each can take work now (docs/features/mcp.md#machines). */
export const registerMachineTools: ToolRegistrar = (server, { services, ctx }) => {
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
        if (ctx.config.role === "runner") {
          throw new AppError(
            "CONFLICT",
            "The board knows its machines, and it can't be reached from this one right now. Try again once it is back.",
          );
        }
        const project: Project | null = hasProjectRef(args) ? findProject(services, args) : null;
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
          return `- ${machine.name}${marks}: ${online}, ${ready}${machine.note ? `. Note: ${machine.note}` : ""}`;
        });
        const heading = project ? `Machines for ${project.title}` : "Machines";
        const own = inCloud(ctx) ? [] : ["- here: the board's own computer, where a task with no machine runs"];
        const none = project && !project.runOn && inCloud(ctx) ? ["The project has no default machine."] : [];
        return textResult([`${heading}:`, ...lines, ...own, ...none].join("\n"));
      }),
  );
};
