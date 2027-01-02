import {
  AgentSessionRef,
  EARLY_PR_NEXT,
  isT3ThreadId,
  prAutomationsApply,
  prWaitsForLocalReview,
  SELF_LINK_T3_REFUSED,
  STATUS_LABELS,
  type TaskLink,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { linkText } from "../../mcp/format.ts";
import { action } from "../types.ts";
import { brief, type TaskBrief } from "./brief.ts";

/** Only the board and its machines say which tmux session a session is in, never the agent. */
function withoutTmux<T extends { tmux?: string }>(ref: T): Omit<T, "tmux"> {
  const { tmux: _tmux, ...rest } = ref;
  return rest;
}

const tmuxOf = (tmux: string | null): { tmux?: string } => (tmux ? { tmux } : {});

interface Linked {
  task: TaskBrief;
  link: TaskLink;
  warning: string | null;
  /** A pull request Sail leaves alone, as its task hasn't started. */
  notStarted: boolean;
  /** A pull request opened before its task's local review ended. */
  early: boolean;
}

export const linkActions = [
  action("links add", {
    run: async (args, on): Promise<Linked> => {
      const { services, ctx, actor, passedOn } = on;
      if ([args.value, args.t3Thread, args.agentSession].filter(Boolean).length !== 1) {
        throw new AppError(
          "VALIDATION",
          on.over === "cli" ? "Say what to link" : "Pass exactly one of value, t3Thread or agentSession.",
        );
      }
      const agentSession = args.agentSession ? AgentSessionRef.safeParse(args.agentSession) : null;
      if (agentSession && !agentSession.success) {
        throw new AppError(
          "VALIDATION",
          `agentSession: ${agentSession.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`,
        );
      }
      const id = services.tasks.resolveId(args.task);
      const { input, warning } = await ctx.integrations
        .resolveLinkInput(
          {
            ...(args.value ? { value: args.value } : {}),
            ...(args.t3Thread
              ? {
                  t3Thread: passedOn
                    ? // In the T3 Code of the machine that passed the call on (ADR 0042).
                      { ...args.t3Thread, machine: { id: passedOn.instanceId, name: passedOn.name } }
                    : args.t3Thread,
                }
              : {}),
            ...(agentSession?.success
              ? {
                  agentSession: passedOn
                    ? {
                        // From a runner of a Cortex that passed its agent's call on (ADR 0042): the link says which
                        // machine the session is on, so the board it is shown on knows where its files are, and the
                        // terminal is what that runner found for it.
                        ...withoutTmux(agentSession.data),
                        machine: { id: passedOn.instanceId, name: passedOn.name },
                        ...tmuxOf(passedOn.tmux ?? null),
                      }
                    : withoutTmux(agentSession.data),
                }
              : {}),
            ...(args.label ? { label: args.label } : {}),
          },
          { fromMachine: Boolean(passedOn) },
        )
        .catch((error: unknown) => {
          // Only here: the panel's users have no t3Thread to pass, so the message itself doesn't mention it.
          if (error instanceof AppError && args.value && isT3ThreadId(args.value)) {
            throw new AppError(error.code, `${error.message}. ${SELF_LINK_T3_REFUSED}`);
          }
          throw error;
        });
      const link = services.links.add(id, input, actor(args.actor), passedOn?.planning ? { planning: true } : {});
      // A session's status is a local file read; show it now rather than at the next poll.
      if (link.kind === "agent_session") void ctx.integrations.refreshLink(link.id).catch(() => {});
      if (link.kind === "pr") ctx.integrations.prLinked(link.id);
      const summary = services.tasks.summary(id);
      const pr = link.kind === "pr";
      // Sail leaves a PR alone until its task starts; say so, since the agent may expect it to be fixed.
      const waiting = pr && summary.kind !== "epic" && !prAutomationsApply(summary.status);
      return {
        task: brief(on, id),
        link,
        warning: warning ?? null,
        notStarted: waiting && summary.status !== "done",
        // A PR linked before the loop ended is reviewed on GitHub too once the task reaches Review; say so, but link anyway.
        early:
          pr &&
          !waiting &&
          prWaitsForLocalReview(summary.status, summary.review, services.reviews.effectiveAutoReview(id)),
      };
    },
    text: ({ task, link, warning, notStarted, early }, { over, services }) =>
      `Linked to ${task.number}: ${linkText(link, services.settings.get().ticketSystems)}` +
      (warning ? `\nWarning: ${warning}` : "") +
      (notStarted
        ? `\nNote: ${task.number} is in ${STATUS_LABELS[task.status]}, so Sail won't review or fix this PR until the task starts (In Progress).`
        : "") +
      (early
        ? `\nNote: local review is on for this task, so this PR was opened before the review loop ended.${over === "mcp" ? ` ${EARLY_PR_NEXT}` : ""}`
        : ""),
  }),

  action("links remove", {
    run: (args, on) => {
      const { services, actor } = on;
      const id = services.tasks.resolveId(args.task);
      const link = services.links.unlink(id, args.value, actor(args.actor));
      return { task: brief(on, id), link };
    },
    text: ({ task, link }, { services }) =>
      `Unlinked from ${task.number}: ${linkText(link, services.settings.get().ticketSystems)}`,
  }),
];
