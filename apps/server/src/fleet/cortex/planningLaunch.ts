import { randomBytes, randomUUID } from "node:crypto";
import {
  AGENT_HARNESSES,
  planningSessionLabel,
  taskLabel,
  tmuxAttachCommand,
  withLaunchToken,
  type LinkInput,
  type Project,
  type SessionLaunchOptions,
  type StartPlanningSessionInput,
  type StartPlanningSessionResult,
  type StartPlanningThreadInput,
  type StartPlanningThreadResult,
  type T3LaunchOptions,
  type TaskSummary,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { launchEffort } from "../../integrations/agents/sessionLaunch.ts";
import { tmuxSessionName } from "../../integrations/remoteTerminal.ts";
import { messageOf, type Logger } from "../../integrations/util.ts";
import { tasksToPlan } from "../../services/planning.ts";
import type { Services } from "../../services/types.ts";
import type { FleetIntegration } from "./index.ts";
import type { RemoteWork } from "./remoteWork.ts";
import { assertFolderThere, assertStarts, type LaunchKind } from "./startChecks.ts";

// One planning session for several of a project's tasks, on the machine the owner picks (ADR 0064,
// docs/features/agent-handoff.md#plan-tasks-several-tasks-at-once). Nothing is handed over, moved or approved: where each task is built, and
// whether, stays as it was. The one thread or session is linked to every task.

export interface PlanningLaunch {
  /** What the machine's own T3 Code offers for a thread in the project's folder there. */
  t3Options(projectId: string, machineId: string): Promise<T3LaunchOptions>;
  /** The same of its CLIs. A planning session starts on each CLI's own default model. */
  sessionOptions(projectId: string, machineId: string): Promise<SessionLaunchOptions>;
  startThread(projectId: string, input: StartPlanningThreadInput, actor: string): Promise<StartPlanningThreadResult>;
  startSession(projectId: string, input: StartPlanningSessionInput, actor: string): Promise<StartPlanningSessionResult>;
}

/** No tier and no model of a task's: planning starts on the CLI's own default, as it does for a single task. */
const NO_MODELS = { "claude-code": null, codex: null, "copilot-cli": null, antigravity: null };

export function createPlanningLaunch(deps: {
  services: () => Pick<Services, "fleet" | "links" | "projects" | "tasks">;
  fleet: Pick<FleetIntegration, "machine" | "can" | "checkouts">;
  work: Pick<RemoteWork, "t3Before" | "sessionOptions" | "planInT3" | "planInSession">;
  log?: Logger;
}): PlanningLaunch {
  const { fleet, work } = deps;
  const log = deps.log ?? console;

  /** The project and the machine, once that machine can start a planning session of this kind for it. */
  const ready = (projectId: string, machineId: string, kind: LaunchKind) => {
    const s = deps.services();
    const project: Project = s.projects.get(projectId);
    const { id, name } = s.fleet.get(machineId);
    const machine = { id, name };
    if (fleet.machine(id)?.connection !== "connected") {
      throw new AppError(
        "CONFLICT",
        `${name} can't be reached; choose another machine, or try again once it's connected`,
      );
    }
    if (fleet.can(id, "planningSessions") === false) {
      throw new AppError(
        "CONFLICT",
        `${name} runs a version that can't start a planning session for several tasks; update it first`,
      );
    }
    if (project.onMachine && project.onMachine.machineId !== id) {
      throw new AppError("CONFLICT", `${project.title}'s folder isn't on ${name}`);
    }
    assertFolderThere(fleet, project, machine);
    assertStarts(fleet, machine, kind);
    return machine;
  };

  /** Links what started to every task, and answers the ones it couldn't be: the session goes on, planning the others. */
  const linkAll = (tasks: readonly TaskSummary[], link: LinkInput, actor: string): string[] =>
    tasks.flatMap((task) => {
      try {
        deps.services().links.add(task.id, link, actor, link.t3Thread ? { planning: true } : {});
        return [];
      } catch (error) {
        log.warn(`[fleet] couldn't link a planning session to ${taskLabel(task)}: ${messageOf(error)}`);
        return [taskLabel(task)];
      }
    });

  return {
    async t3Options(projectId, machineId) {
      const machine = ready(projectId, machineId, "t3");
      const options = (await work.t3Before(machine, {
        op: "projectOptions",
        projectId,
        task: { labels: [], suggestedModel: null },
      })) as T3LaunchOptions;
      // The board's model for new sessions is about implementing: planning keeps T3 Code's own default.
      return { ...options, suggestion: null, taskBranches: [] };
    },

    async sessionOptions(projectId, machineId) {
      const machine = ready(projectId, machineId, "session");
      const there = await work.sessionOptions(machine, projectId);
      return { ...there, models: NO_MODELS, tier: null, model: null, machine: { name: machine.name } };
    },

    async startThread(projectId, { machineId, tasks: refs, ...input }, actor) {
      const tasks = tasksToPlan(deps.services(), projectId, refs);
      const machine = ready(projectId, machineId, "t3");
      const label = planningSessionLabel(tasks);
      const thread = await work.planInT3(machine, {
        op: "plan",
        projectId,
        taskIds: tasks.map((t) => t.id),
        input: { ...input, title: label },
        actor,
      });
      return { thread, unlinked: linkAll(tasks, { t3Thread: thread, label }, actor) };
    },

    async startSession(projectId, input, actor) {
      const { harness, machineId } = input;
      const tasks = tasksToPlan(deps.services(), projectId, input.tasks);
      const effort = launchEffort(harness, input.effort);
      const machine = ready(projectId, machineId, "session");
      const runId = randomUUID();
      const sessionId = AGENT_HARNESSES[harness].presetSessionId ? runId : null;
      const tmux = tmuxSessionName(runId);
      // A CLI that picks its own id links itself to every task: the token tells the machine which terminal it is in.
      const launch = sessionId === null ? randomBytes(9).toString("hex") : undefined;
      const label = planningSessionLabel(tasks);
      const { cwd, session } = await work.planInSession(machine, {
        op: "plan",
        projectId,
        taskIds: tasks.map((t) => t.id),
        harness,
        sessionId,
        label,
        tmux,
        ...(launch ? { launch } : {}),
        start: {
          model: input.model,
          effort,
          permissions: input.permissions,
          prompt: launch ? withLaunchToken(input.prompt, harness, launch) : input.prompt,
        },
        actor,
      });
      return {
        command: tmuxAttachCommand(tmux),
        cwd,
        detached: { machine: machine.name, tmux },
        unlinked: session ? linkAll(tasks, { agentSession: session, label }, actor) : [],
      };
    },
  };
}
