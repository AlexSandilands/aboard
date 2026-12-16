import {
  taskLabel,
  AGENT_HARNESSES,
  AgentHarness,
  AgentSessionRef,
  EARLY_PR_NEXT,
  isT3ThreadId,
  OFFERED_HARNESSES,
  orList,
  prAutomationsApply,
  prWaitsForLocalReview,
  STATUS_LABELS,
  SELF_LINK_ENV_RULE,
  SELF_LINK_FAILED,
  SELF_LINK_OTHER_HOST,
  SELF_LINK_SUBAGENT,
  SELF_LINK_T3_REFUSED,
  SELF_LINK_WHEN,
  selfLinkHostLine,
} from "@repo/contracts";
import { z } from "zod";
import { AppError } from "../../errors.ts";
import { linkText } from "../format.ts";
import { actorField, run, t3ThreadField, taskField, textResult, type ToolRegistrar } from "../shared.ts";

const HARNESS_NAMES = orList(OFFERED_HARNESSES.map((h) => AGENT_HARNESSES[h].label));

/** link: attach PRs, ticket keys, T3 threads, agent sessions and URLs; unlink: take one off again. */
export const registerLinkTools: ToolRegistrar = (server, { services, ctx, actor, passedOn }) => {
  server.registerTool(
    "link",
    {
      title: "Link a PR, ticket, T3 thread, agent session or URL",
      description:
        "Attach a link to a task. Idempotent. `value` may be a GitHub/Azure DevOps/Bitbucket PR URL (GitHub PRs " +
        "show live state: checks, review, conflicts), a ticket key or URL from a ticket system the board is set up " +
        "for, a t3code:// thread link, a T3 thread ID, or any URL. " +
        "Link the task's ticket when the task is created or picked up, and the PR once you have opened it: with " +
        "auto-review on that is after the local review loop ends (move_task to review and finish the loop first; " +
        "Sail's PR review waits for it, and a PR opened earlier is reviewed on GitHub too), otherwise before " +
        `move_task to review. ${SELF_LINK_WHEN} ${selfLinkHostLine("t3-code", null, "")} It lets the user jump back to ` +
        `your thread. In ${HARNESS_NAMES} ` +
        "(inside T3 Code too, except Antigravity, which links only its T3 thread there), also pass `agentSession` with your own session: the board can reopen it in a terminal and " +
        'shows whether it is running. Give a session a `label` saying what it does ("Implementing #107", "Planning #107", or "Orchestrating #107" for an epic you run): ' +
        `the board shows it as the session's name, and linking the same session again with a new label renames it. ${SELF_LINK_SUBAGENT} ` +
        `${SELF_LINK_ENV_RULE} ${SELF_LINK_OTHER_HOST} ${SELF_LINK_FAILED} Pass one of value, t3Thread or agentSession per call.`,
      inputSchema: {
        task: taskField,
        value: z
          .string()
          .optional()
          .describe(
            'PR URL, ticket key or URL, t3code:// link, T3 thread ID (the full ID T3\'s "Copy thread ID" gives; the board ' +
              "adds the environment and checks the thread exists) or URL.",
          ),
        t3Thread: t3ThreadField.optional(),
        agentSession: z
          .object({
            // The schema still takes every harness, so a session of one the board doesn't offer can be linked by
            // hand; the text names only the offered ones.
            harness: AgentHarness.describe(
              `${orList(OFFERED_HARNESSES.map((h) => `"${h}"`))}: the CLI you are running in.`,
            ),
            sessionId: z.string().describe(
              `Your session id, a UUID: ${OFFERED_HARNESSES.map((h) => AGENT_HARNESSES[h])
                .map((h) => `$${h.idEnvVar} in ${h.label}`)
                .join(", ")}. Read that one variable with the shell; don't guess it.`,
            ),
            cwd: z.string().describe("Absolute path of the folder the session runs in (your cwd)."),
            launch: z
              .string()
              .optional()
              .describe(
                "The launch token the board's first message gave this session, when it gave one. Pass it as given; leave it out otherwise.",
              ),
          })
          .optional()
          .describe(`Your own ${HARNESS_NAMES} session, so the user can reopen it from the board.`),
        label: z
          .string()
          .optional()
          .describe(
            'Display label. For agentSession, what this session does: "Implementing #107", "Planning #107", or "Orchestrating #107" for an epic.',
          ),
        actor: actorField,
      },
    },
    (args) =>
      run(async () => {
        if ([args.value, args.t3Thread, args.agentSession].filter(Boolean).length !== 1) {
          throw new AppError("VALIDATION", "Pass exactly one of value, t3Thread or agentSession.");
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
                    agentSession:
                      // An agent on a runner links a session that is on this machine: the link says which, so the
                      // board it is shown on knows where the session's files are.
                      ctx.config.role === "runner"
                        ? {
                            ...withoutTmux(agentSession.data),
                            machine: { id: ctx.instanceId, name: services.settings.get().machineName },
                            // A session the board opened here in tmux, that links itself (Codex): where to find it.
                            ...tmuxOf(
                              ctx.integrations.runnerHost.interactive.terminalFor({
                                taskId: id,
                                harness: agentSession.data.harness,
                                sessionId: agentSession.data.sessionId,
                                cwd: agentSession.data.cwd,
                                launch: args.agentSession?.launch,
                              }),
                            ),
                          }
                        : passedOn
                          ? {
                              // The same, from a runner of a Cortex that passed its agent's call on (ADR 0042): the
                              // machine is the one that called, and the terminal is what that runner found for it.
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
        const link = services.links.add(id, input, actor(args.actor));
        // A session's status is a local file read; show it now rather than at the next poll.
        if (link.kind === "agent_session") void ctx.integrations.refreshLink(link.id).catch(() => {});
        if (link.kind === "pr") ctx.integrations.prLinked(link.id);
        const summary = services.tasks.summary(id);
        // Sail leaves a PR alone until its task starts; say so, since the agent may expect it to be fixed.
        const waiting = link.kind === "pr" && summary.kind !== "epic" && !prAutomationsApply(summary.status);
        const notStarted =
          waiting && summary.status !== "done"
            ? `\nNote: ${taskLabel(summary)} is in ${STATUS_LABELS[summary.status]}, so Sail won't review or fix this PR until the task starts (In Progress).`
            : "";
        // A PR linked before the loop ended is reviewed on GitHub too once the task reaches Review; say so, but link anyway.
        const early =
          link.kind === "pr" &&
          !waiting &&
          prWaitsForLocalReview(summary.status, summary.review, services.reviews.effectiveAutoReview(id));
        return textResult(
          `Linked to ${taskLabel(summary)}: ${linkText(link, services.settings.get().ticketSystems)}${warning ? `\nWarning: ${warning}` : ""}` +
            notStarted +
            (early
              ? `\nNote: local review is on for this task, so this PR was opened before the review loop ended. ${EARLY_PR_NEXT}`
              : ""),
        );
      }),
  );

  server.registerTool(
    "unlink",
    {
      title: "Remove a link from a task",
      description:
        "Remove a link from a task that is wrong, such as a ticket key the board linked from the title that is not a " +
        "ticket, or a PR you linked by mistake. `value` is what `link` takes (a PR or ticket URL, or a ticket key), or " +
        "the link's id. It is refused when the task has no such link. Only remove links that are wrong: a ticket or " +
        "PR the task really belongs to stays.",
      inputSchema: {
        task: taskField,
        value: z.string().describe("The link's URL or ticket key, as shown on the task, or its link id."),
        actor: actorField,
      },
    },
    (args) =>
      run(() => {
        const id = services.tasks.resolveId(args.task);
        const link = services.links.unlink(id, args.value, actor(args.actor));
        const summary = services.tasks.summary(id);
        return textResult(
          `Unlinked from ${taskLabel(summary)}: ${linkText(link, services.settings.get().ticketSystems)}`,
        );
      }),
  );
};

/** Only the board and its machines say which tmux session a session is in, never the agent. */
function withoutTmux<T extends { tmux?: string }>(ref: T): Omit<T, "tmux"> {
  const { tmux: _tmux, ...rest } = ref;
  return rest;
}

const tmuxOf = (tmux: string | null): { tmux?: string } => (tmux ? { tmux } : {});
