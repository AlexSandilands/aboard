import { z } from "zod";
import { PlanTaskIds } from "./planPrompt.ts";
import { AgentHarness } from "./providers/agentSessions.ts";
import { CliEffort } from "./providers/modelTiers.ts";
import { CliModel, SessionPermissions, StartSessionResult } from "./providers/sessionLaunch.ts";
import { StartT3ThreadInput } from "./providers/t3Launch.ts";
import { T3ThreadRef } from "./schemas.ts";

// One planning session for several of a project's tasks, started on a machine from the board (ADR 0064,
// docs/features/agent-handoff.md#plan-tasks-several-tasks-at-once). It hands no task over and approves none: it only gets them planned.

/** `GET /api/projects/:id/planning/{t3,session}-options`: the machine whose T3 Code or CLIs are asked. */
export const PlanningOptionsQuery = z.object({ machineId: z.string().min(1) });
export type PlanningOptionsQuery = z.infer<typeof PlanningOptionsQuery>;

/** `POST /api/projects/:id/planning/t3-threads`. It always runs in the project's own folder, so it names no workspace. */
export const StartPlanningThreadInput = StartT3ThreadInput.pick({
  commandId: true,
  threadId: true,
  prompt: true,
  modelSelection: true,
  runtimeMode: true,
}).extend({ machineId: z.string().min(1), tasks: PlanTaskIds });
export type StartPlanningThreadInput = z.infer<typeof StartPlanningThreadInput>;

/** `POST /api/projects/:id/planning/sessions`. */
export const StartPlanningSessionInput = z.object({
  machineId: z.string().min(1),
  tasks: PlanTaskIds,
  harness: AgentHarness,
  prompt: z.string().trim().min(1).max(100_000),
  /** Null runs the CLI's own default, as does a null effort. */
  model: CliModel.nullable(),
  effort: CliEffort.nullable(),
  permissions: SessionPermissions,
});
export type StartPlanningSessionInput = z.infer<typeof StartPlanningSessionInput>;

/**
 * Labels (`#4`) of the tasks the session couldn't be linked to, though it started: one deleted or made a manual task as
 * it did, say. The session is kept, as it plans the others.
 */
const unlinked = z.array(z.string());

export const StartPlanningThreadResult = z.object({ thread: T3ThreadRef, unlinked });
export type StartPlanningThreadResult = z.infer<typeof StartPlanningThreadResult>;

export const StartPlanningSessionResult = StartSessionResult.pick({ command: true, cwd: true, detached: true }).extend({
  unlinked,
});
export type StartPlanningSessionResult = z.infer<typeof StartPlanningSessionResult>;
