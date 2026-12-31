import {
  classifyLink,
  isT3ThreadId,
  needsApproval,
  rejectedValueText,
  SELF_LINK_T3_REFUSED,
  type CommandArgs,
  type LinkInput,
  type PlanInput,
  type Project,
  type SuggestedModelInput,
  type T3ThreadRef,
  type TaskSummary,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { machineArgs, newTaskMachineNote, type MachineArgs } from "../../mcp/machineNames.ts";
import {
  callerMachine,
  checkValue,
  hasProjectRef,
  requireWritingProject,
  sailValue,
  writingProject,
  type WritingProjectArgs,
} from "../../mcp/shared.ts";
import type { CommandOn } from "../types.ts";

/** Refuses a task or an epic that names no project, in the words of whoever asks. */
export function requireProject(args: WritingProjectArgs, on: CommandOn, { general = true } = {}): void {
  if (on.over === "cli" && !args.general && !hasProjectRef(args)) {
    throw new AppError(
      "VALIDATION",
      `Name the project with --project${general ? ", or pass --general for work that belongs to no repository" : ""}`,
    );
  }
  requireWritingProject(args);
}

/**
 * The links to create a task with, and what to say about the values left out. A value that can't be linked (one no
 * ticket system matches, on a board with no systems, or a T3 thread the board can't find) would otherwise fail the
 * whole create. Values go through resolveLinkInput first, as on `link`, so a bare T3 thread id works here too.
 */
export async function linkInputs(
  { services, ctx, passedOn }: Pick<CommandOn, "services" | "ctx" | "passedOn">,
  args: { links?: string[] | undefined; t3Thread?: T3ThreadRef | undefined },
): Promise<{ links: LinkInput[]; notes: string[] }> {
  const ticketSystems = services.settings.get().ticketSystems;
  const known = (value: string) =>
    isT3ThreadId(value) ||
    classifyLink(value, { ticketSystems }) !== null ||
    classifyLink(value.toUpperCase(), { ticketSystems })?.kind === "ticket";
  const values = args.links ?? [];
  const links: LinkInput[] = [];
  const notes: string[] = [];
  for (const value of values.filter(known)) {
    try {
      const { input, warning } = await ctx.integrations.resolveLinkInput({ value });
      links.push(input);
      if (warning) notes.push(`Warning: ${warning}.`);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      const retry = isT3ThreadId(value) ? ` ${SELF_LINK_T3_REFUSED}` : "";
      notes.push(`Not linked: ${rejectedValueText(value)} (${error.message}).${retry}`);
    }
  }
  if (args.t3Thread) {
    // In the T3 Code of the machine that passed the call on (ADR 0042), as on `link`.
    const machine = passedOn ? { machine: { id: passedOn.instanceId, name: passedOn.name } } : {};
    links.push({ t3Thread: { ...args.t3Thread, ...machine } });
  }
  const skipped = values.filter((value) => !known(value)).map(rejectedValueText);
  if (skipped.length) {
    notes.push(
      `Not linked: ${skipped.join(", ")} (no ticket system set up in Settings matches ${skipped.length === 1 ? "it" : "them"}).`,
    );
  }
  return { links, notes };
}

/** The machine to set on a new task, checked before anything is made; null for none named. */
function newTaskMachine({ ctx }: CommandOn, args: MachineArgs & { manual?: boolean | undefined }): string | null {
  const runOn = machineArgs(ctx, args);
  if (runOn && args.manual) {
    throw new AppError("VALIDATION", "A manual task is a person's to do, so no machine runs it.");
  }
  return runOn ?? null;
}

/** What was made, for the answer. */
export interface MadeTask {
  id: string;
  project: Pick<Project, "id" | "title" | "workspaceRoot" | "repository" | "onMachine">;
  /** The board had no project for it, so this made one. */
  newProject: boolean;
  /** What to know of it: links left out, and why its machine can't take it yet. */
  notes: string[];
}

/** Makes a task, with its `plan` or for the backlog. */
export async function makeTask(
  args: CommandArgs<"tasks add">,
  on: CommandOn,
  { plan, status }: { plan?: PlanInput | null; status?: "planned" } = {},
): Promise<MadeTask> {
  const { services, ctx, actor } = on;
  const runOn = newTaskMachine(on, args);
  const { project, created } = writingProject(services, args, callerMachine(on));
  if (args.targetBranch) await ctx.integrations.checkTargetBranch(project.id, args.targetBranch);
  const { links, notes } = await linkInputs(on, args);
  const waits = newTaskMachineNote(ctx, project.id, runOn).trim();
  const { id } = services.tasks.create(
    {
      projectId: project.id,
      title: args.title,
      ...(args.description ? { description: args.description } : {}),
      ...(args.epic ? { epicId: args.epic } : {}),
      ...(status ? { status } : {}),
      ...(args.blockedBy?.length ? { blockedBy: args.blockedBy } : {}),
      ...(plan ? { plan } : {}),
      ...(links.length ? { links } : {}),
      ...(args.labels?.length ? { labels: args.labels } : {}),
      ...(args.sail ? { sail: sailValue(args.sail) } : {}),
      ...checkValue(args),
      ...(args.priority ? { priority: true } : {}),
      ...(args.targetBranch ? { targetBranch: args.targetBranch } : {}),
      ...(args.manual ? { manual: true } : {}),
      ...(args.cameFrom ? { cameFrom: args.cameFrom } : {}),
      actor: actor(args.actor),
    },
    { runOn },
  );
  return { id, project, newProject: created, notes: [...notes, ...(waits ? [waits] : [])] };
}

/** ` A note. Another.`, to follow a sentence; empty for none. */
export const notesText = (notes: readonly string[]): string => notes.map((note) => ` ${note}`).join("");

/** What a create says of the gate, after its own words; empty when nothing waits. */
export const needsApprovalNote = (task: TaskSummary, { over }: Pick<CommandOn, "over">): string =>
  !needsApproval(task)
    ? ""
    : over === "cli"
      ? " It needs approving on the board before anything starts on it."
      : ` It needs the user's approval before anything starts on it${
          task.sail === true
            ? '; once it is planned, tell them to say yes in the list "Start these tasks?" at the top of Needs attention, or to their connector'
            : ""
        }.`;

/** The suggested model as the CLI takes it, in two flags. Undefined when neither was given. */
export function suggestedModelOf(args: {
  suggestedModel?: SuggestedModelInput | null | undefined;
  tier?: SuggestedModelInput["tier"] | null | undefined;
  tierReason?: string | undefined;
}): SuggestedModelInput | null | undefined {
  if (args.suggestedModel !== undefined) return args.suggestedModel;
  if (args.tier) return { tier: args.tier, ...(args.tierReason ? { reason: args.tierReason } : {}) };
  if (args.tier === null && !args.tierReason) return null;
  if (args.tierReason) throw new AppError("VALIDATION", "Say which tier the reason is for, with --tier");
  return undefined;
}
