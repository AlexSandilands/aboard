import { AppError } from "../../errors.ts";
import { batchedCompletionHint } from "../../mcp/format.ts";
import { planFromArgs } from "../../mcp/shared.ts";
import { planToMarkdown, type CommandArgs, type PlanPhase } from "@repo/contracts";
import { lines } from "../text.ts";
import { action } from "../types.ts";
import { brief, changedText } from "./brief.ts";
import { suggestedModelOf } from "./newTask.ts";

const SHOWN_DELETED = 15;

const MARKS = { todo: "[ ]", in_progress: "[~]", done: "[x]", blocked: "[!]", skipped: "[-]" } as const;

/** A plan to look at: each step by the number the other commands take. `planToMarkdown` is the one to change and set again. */
const planText = (phases: readonly PlanPhase[]): string =>
  phases
    .map((phase, p) =>
      [
        `${p + 1}. ${phase.title}`,
        ...phase.steps.flatMap((step, s) => [
          `  ${p + 1}.${s + 1} ${MARKS[step.status]} ${step.title}`,
          ...(step.notes ? step.notes.split("\n").map((line) => `        ${line}`.trimEnd()) : []),
        ]),
      ].join("\n"),
    )
    .join("\n\n");

type EditArgs = CommandArgs<"plan edit">;
type StepChange = NonNullable<EditArgs["steps"]>[number];

/** The changes `--move`, `--rename` and `--status` ask for, one for each step, after those given as JSON. */
function changesOf({ steps = [], phases = [], move = [], rename = [], status = [] }: EditArgs) {
  const byStep = new Map<string, StepChange>();
  const change = (step: string, what: Omit<StepChange, "step">): void => {
    byStep.set(step, { ...(byStep.get(step) ?? { step }), ...what });
  };
  const renamed = [...phases];
  for (const text of move) {
    const [step, where, ref] = text.trim().split(/\s+/) as [string, "before" | "after" | "phase", string];
    change(step, { move: { [where]: ref } });
  }
  for (const text of rename) {
    const at = text.indexOf("=");
    const [ref, title] = [text.slice(0, at).trim(), text.slice(at + 1).trim()];
    // A phase goes by one number, a step by two.
    if (/^\d+$/.test(ref)) renamed.push({ phase: ref, title });
    else change(ref, { title });
  }
  for (const text of status) {
    const [step, to] = text.split("=") as [string, StepChange["status"]];
    change(step, { status: to });
  }
  return { steps: [...steps, ...byStep.values()], phases: renamed };
}

export const planActions = [
  action("plan show", {
    run: ({ task, markdown = false }, on) => {
      const { services } = on;
      const { id, planContext, phases, currentStep } = services.tasks.detail(services.tasks.resolveId(task));
      return { task: brief(on, id), context: planContext, phases, current: currentStep?.index ?? null, markdown };
    },
    text: ({ task, context, phases, current, markdown }) => {
      if (markdown) return planToMarkdown(phases);
      return lines(
        `${task.number} ${task.title}`,
        phases.length === 0
          ? "It has no plan yet."
          : `${task.progress.done} of ${task.progress.total} steps done${current ? `, now on ${current}` : ""}`,
        context && `\n${context}`,
        phases.length > 0 && `\n${planText(phases)}`,
      );
    },
  }),

  action("plan set", {
    run: (args, on) => {
      const { services, actor } = on;
      const id = services.tasks.resolveId(args.task);
      const plan = planFromArgs({ ...args, suggestedModel: suggestedModelOf(args) ?? undefined });
      if (!plan) {
        throw new AppError(
          "VALIDATION",
          on.over === "cli" ? "Give the plan: `--file plan.md`, or `--plan` with the text" : "Pass phases or markdown.",
        );
      }
      const deleted = services.plans.deletionsOf(id, plan);
      services.plans.setPlan(id, plan, actor(args.actor), { protectStarted: !args.allowDeletes });
      return { task: brief(on, id), deleted: deleted.map(({ label, title }) => ({ step: label, title })) };
    },
    text: ({ task, deleted }, on) => {
      const shown = deleted.slice(0, SHOWN_DELETED).map((d) => `${d.step} ${d.title}`);
      const more = deleted.length - shown.length;
      const dropped =
        deleted.length > 0
          ? `\nDeleted ${deleted.length} step(s): ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`
          : "";
      return changedText(on, task, `Plan set for ${task.number}.${dropped}`, {
        planningHints: true,
        selfLink: `Planning ${task.number}`,
      });
    },
  }),

  action("plan edit", {
    run: (args, on) => {
      const { services, actor } = on;
      const { steps, phases } = changesOf(args);
      if (on.over === "cli" && steps.length + phases.length === 0) {
        throw new AppError("VALIDATION", "Say what to change: --move, --rename or --status");
      }
      const id = services.tasks.resolveId(args.task);
      const before = services.tasks.detail(id).phases;
      const after = services.plans.updatePlan(
        id,
        {
          ...(steps.length
            ? {
                steps: steps.map(({ notes, move, ...rest }) => ({
                  ...rest,
                  ...(notes !== undefined ? { notes: notes === "" ? null : notes } : {}),
                  ...(move ? { move } : {}),
                })),
              }
            : {}),
          ...(phases.length ? { phases } : {}),
        },
        actor(args.actor),
      );
      const task = brief(on, id);
      return {
        task,
        steps: steps.length,
        phases: phases.length,
        // Only mid-work: at Review or Done the open-steps hint asks for exactly this catch-up.
        hint: after.status === "in_progress" ? batchedCompletionHint(before, after.phases, `"${task.number}"`) : null,
      };
    },
    text: ({ task, steps, phases, hint }, on) => {
      const counts = [...(steps ? [`${steps} step(s)`] : []), ...(phases ? [`${phases} phase(s)`] : [])].join(" and ");
      const batched = hint && on.over === "mcp" ? `\n\n${hint}` : "";
      return changedText(on, task, `Updated ${counts} in the plan.${batched}`, { captureHint: true, pickHint: true });
    },
  }),

  action("plan add", {
    run: (args, on) => {
      const { services, actor } = on;
      const steps = [...(args.titles ?? []).map((title) => ({ title })), ...(args.steps ?? [])];
      if (steps.length === 0) throw new AppError("VALIDATION", "Say which steps to add, each in quotes");
      const id = services.tasks.resolveId(args.task);
      const who = actor(args.actor);
      let phaseId: string;
      if (args.newPhase) {
        if (args.phase) {
          throw new AppError(
            "VALIDATION",
            on.over === "cli"
              ? "Give either --phase or --new-phase, not both"
              : "Pass either phase or newPhase, not both.",
          );
        }
        phaseId = services.plans.addPhase(id, args.newPhase, who).id;
      } else {
        const { phases } = services.tasks.detail(id);
        const ref = args.phase?.trim();
        const found = !ref
          ? phases.at(-1)
          : /^\d+$/.test(ref)
            ? phases[Number(ref) - 1]
            : phases.find((p) => p.id === ref);
        if (!found) {
          throw new AppError(
            "NOT_FOUND",
            phases.length === 0
              ? on.over === "cli"
                ? "This task has no phases yet. Name a new one with --new-phase, or use `plan set`"
                : "This task has no phases yet. Pass newPhase, or use set_plan."
              : `Phase not found: ${ref}`,
          );
        }
        phaseId = found.id;
      }
      services.plans.addSteps(
        phaseId,
        steps.map(
          ({ title, ...rest }: { title: string; notes?: string | undefined; status?: StepChange["status"] }) => ({
            title,
            ...(rest.notes !== undefined ? { notes: rest.notes } : {}),
            ...(rest.status ? { status: rest.status } : {}),
          }),
        ),
        who,
      );
      return { task: brief(on, id), added: steps.length };
    },
    text: ({ task, added }, on) =>
      changedText(on, task, `Added ${added} step(s).`, {
        // A Mockup first task gets its build steps here, after the pick, so set_plan couldn't ask for the capture.
        captureHint: on.services.tasks.summary(task.id).mockupFirst,
      }),
  }),
];
