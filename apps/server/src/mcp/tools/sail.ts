import {
  actionScripts,
  AUTOMATION_DRAFT_NOTE_MAX,
  AUTOMATION_DRAFT_TTL_DAYS,
  automationDraftPath,
  SAIL_FIX_PRS,
  SAIL_REVIEW_PRS,
  CONFLICT_REVIEWS_USED_UP,
  REVIEW_ROUNDS_USED_UP,
  canRetryRun,
  FIX_GAVE_UP_KEY_PREFIX,
  effectiveVariables,
  variableHasValue,
  variablesNamedBy,
  type AutomationDraft,
} from "@repo/contracts";
import { z } from "zod";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import { FRESH_BUDGETS_PER_PR, freshBudgetRefusal } from "../../sail/automations/fixPrs.ts";
import {
  actorField,
  boardInCloud,
  boardUrl,
  run,
  taskField,
  taskResult,
  textResult,
  type ToolRegistrar,
} from "../shared.ts";

/** What an automation is written as, for the tools that take one. */
export const automationField = z
  .record(z.string(), z.unknown())
  .describe(
    "The automation as a shared automation file (format and version are filled in). Fields: name (up to 80 " +
      "characters); description (what it does, for the user); trigger, one of {kind: 'status_change', to, " +
      "from?} (statuses backlog|planned|in_progress|review|done), {kind: 'pr_event', event: " +
      "linked|new_head|checks_failing|conflict|merged}, {kind: 'stale', status, hours}, {kind: " +
      "'blocker_finished'} or {kind: 'schedule', schedule: {kind: 'weekly', days: [0-6, 0 is Sunday], time: " +
      "'HH:MM'} | {kind: 'hourly', everyHours} | {kind: 'minutes', everyMinutes (5-1440)}}; filters: {labels, " +
      "epicTasks?: false to skip tasks in epics} (not for a schedule; where it runs, projects and epics, is " +
      "the user's to pick, so never name them; a change with replaces keeps the automation's own epicTasks); action, one of {kind: 'agent', prompt, skill?, model?: {tier: light|standard|deep} " +
      "(omit it to inherit the automation's Model setting, then the task's), " +
      "onPrBranch?, allowedTools?: ['mcp__server__tool'], check?: {language, body, timeoutSeconds?}, " +
      "untrustedItems?}, {kind: 'shell', command, timeoutSeconds?} or {kind: 'script', language: " +
      "python|node|powershell|sh, body, timeoutSeconds?}; inputs: [{name, label, type: text|number|boolean, " +
      "default}] for values the user picks; slots: [{name, label, description}] for tools the agent needs from " +
      "the user's own MCP servers (agent only; never name a server in the prompt; they run on the provider " +
      "the user chose for their own MCP servers, so never set mcpProvider). A prompt reads " +
      "{{task.title}}, {{task.number}}, {{task.id}}, {{task.status}}, {{pr.url}}, {{project.name}}, " +
      "{{project.path}}, {{project.repo_url}}, {{automation.name}}, {{inputs.<name>}} and {{vars.<name>}} " +
      "(the user's variables, such as a Jira key); a command or script reads them as environment variables " +
      "or JSON on stdin, never as {{...}}.",
  );

/** One line per variable the draft reads that some project has no value for, or none. */
function missingVariables(services: Services, draft: AutomationDraft): string[] {
  const board = services.settings.get().automationVariables;
  const projects = services.projects.list();
  return variablesNamedBy(draft.bundle.action).flatMap((name) => {
    const lacking = projects.filter((p) => !variableHasValue(effectiveVariables(board, p), name)).map((p) => p.title);
    if (lacking.length === 0) return [];
    return lacking.length === projects.length
      ? [`- ${name}: not set on the board or in any project`]
      : [`- ${name}: no value in ${lacking.join(", ")}`];
  });
}

/**
 * retry_sail_run, which lifts no limit but one (the engine decides whether there is still work, under the user's
 * switches, pause and caps; retrying Review PRs' "rounds used up" notice allows the PR one more review round, which its
 * description says to do only when the user asks, and retrying Fix PRs' "gave up" notice gives that budget a fresh
 * start, at most FRESH_BUDGETS_PER_PR times), and draft_automation, which saves nothing that runs: only the user's import on the board's page
 * does. Neither switches Sail on or changes what it may do.
 */
export const registerSailTools: ToolRegistrar = (server, { services, ctx, actor }) => {
  server.registerTool(
    "retry_sail_run",
    {
      title: "Retry a task's failed Sail run",
      description:
        "Let Sail try a task's failed or skipped run again, such as a PR review or a start that a board restart " +
        "interrupted (get_task shows it under attention or in its Logbook). Clears its attention flag; on its next " +
        "pass, within a minute, the automation acts again if there is still work, under the user's switches, pause and " +
        "limits. Rounds and attempts no longer count the retried run. Use it instead of pushing an empty commit to " +
        "re-trigger a review. Retry a run once its cause is gone: one that fails the same way again wastes a run. " +
        "Retrying Review PRs' notice that a PR changed after its last review round (or after its last conflict " +
        "resolution review) allows that PR one more review: do that only when the user asks for it. Fix PRs' notices " +
        'that it gave up on a PR ("Sail gave up on PR #…") are left alone unless you pass freshBudget: true, ' +
        "which retries the newest one and gives that budget of attempts (or the attempts at that head commit) a fresh " +
        `start, at most ${FRESH_BUDGETS_PER_PR} times per budget per PR, after which it is refused with the reason; ` +
        "Fix PRs then nudges the task's live thread or starts a new session. Do that only when what is left on the PR " +
        "looks fair and worth doing.",
      inputSchema: {
        task: taskField,
        automation: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "Which automation's run, by key or title (e.g. review_prs or Review PRs). Default: any. Takes the newest run that can be retried, and Review PRs' notice that a PR's reviews are used up only when there is no other.",
          ),
        freshBudget: z
          .boolean()
          .optional()
          .describe(
            "true: retry Fix PRs' newest notice that it gave up on the task's PR, giving it a fresh budget of attempts. automation is ignored.",
          ),
        actor: actorField,
      },
    },
    (args) =>
      run(() => {
        const taskId = services.tasks.resolveId(args.task);
        const titles = new Map(services.sail.automations().map((a) => [a.key, a.title]));
        const wanted = args.automation?.toLowerCase();
        const all = services.sail.runsForTask(taskId).filter((r) => !r.dryRun);
        // Retrying one of these spends one of the PR's fresh budgets, so it is never the default pick.
        const isNotice = (r: (typeof all)[number]) =>
          r.automation === SAIL_FIX_PRS && r.dedupeKey.startsWith(FIX_GAVE_UP_KEY_PREFIX);
        const runs = args.freshBudget
          ? all.filter(isNotice)
          : all.filter((r) => !wanted || r.automation === wanted || titles.get(r.automation)?.toLowerCase() === wanted);
        // A run the same automation has run again since (its next head, its next try) is history: the service refuses it.
        // A notice for a head the PR has moved past grants nothing: the new head's attempts are counted afresh anyway.
        const heads = new Set(
          services.tasks
            .summary(taskId)
            .links.flatMap((l) => (l.kind === "pr" && l.snapshot?.headOid ? [l.snapshot.headOid] : [])),
        );
        const staleHead = (r: (typeof all)[number]) => {
          const what = r.dedupeKey.slice(r.dedupeKey.lastIndexOf(":") + 1);
          return /^[0-9a-f]{40}$/.test(what) && !heads.has(what);
        };
        const retryable = runs.filter((r) => canRetryRun(r, all) && (args.freshBudget ? !staleHead(r) : !isNotice(r)));
        // Retrying one of these allows the PR one more review, which is the user's call: only when nothing else is left.
        const grantsReview = (r: (typeof all)[number]) =>
          r.automation === SAIL_REVIEW_PRS &&
          (r.output?.[REVIEW_ROUNDS_USED_UP] === true || r.output?.[CONFLICT_REVIEWS_USED_UP] === true);
        // The newest notice whose budget still has a fresh start to give; with none, the newest one's refusal says why.
        const target = args.freshBudget
          ? (retryable.find((r) => freshBudgetRefusal(r, all) === null) ?? null)
          : (retryable.find((r) => !grantsReview(r)) ?? retryable[0] ?? null);
        if (!target && args.freshBudget && retryable[0]) {
          throw new AppError("CONFLICT", freshBudgetRefusal(retryable[0], all)!);
        }
        if (!target) {
          if (args.freshBudget) {
            throw new AppError(
              "NOT_FOUND",
              "Fix PRs hasn't given up on this task's PR, so there is no budget to renew.",
            );
          }
          const which = args.automation ? `${args.automation} ` : "";
          const notice = runs.some((r) => isNotice(r) && canRetryRun(r, all))
            ? " Fix PRs gave up on its PR: pass freshBudget: true to give it a fresh budget, if what is left is worth it."
            : "";
          throw new AppError("NOT_FOUND", `This task has no failed or skipped ${which}Sail run to retry.${notice}`);
        }
        const retried = services.sail.retry(target.id, actor(args.actor));
        const title = titles.get(retried.automation) ?? retried.automation;
        return taskResult(
          ctx,
          taskId,
          `Asked ${title} to try again (${target.summary}). Its next pass acts if there is still work; ` +
            "follow it in the task's Logbook.",
        );
      }),
  );

  // A board in the cloud has its own, which saves the automation switched off (tools/automations.ts); so does a runner
  // of one, which passes it on.
  if (boardInCloud(ctx)) return;
  server.registerTool(
    "draft_automation",
    {
      title: "Draft a custom automation, or a change to one, for the user to review",
      description:
        'Write a custom Sail automation for the user when they ask for one ("every morning, ...", "when a PR ' +
        'merges, ..."), or a new version of one of their custom automations with replaces. It saves nothing that runs: ' +
        `the board keeps it as a draft for ${AUTOMATION_DRAFT_TTL_DAYS} days and gives you a link to its review page. ` +
        "For a new automation the user reads it, confirms any script, fills in inputs and tool slots, and imports it; " +
        "it comes in in Preview, where it records what it would do and does none of it (a check script still runs for " +
        "real) until the user turns it on. For a change (replaces) the user sees a before/after diff and applies it: " +
        "the automation changes in place and keeps its id, switches, projects and run history. Give the user the link " +
        "and say they must review it; never claim it is set up or changed. A draft with problems is refused with every " +
        "problem listed: fix them all and call again. Each call makes a new draft.",
      inputSchema: {
        automation: automationField,
        note: z
          .string()
          .trim()
          .max(AUTOMATION_DRAFT_NOTE_MAX)
          .optional()
          .describe(
            "To the user, shown above the draft: what it is for and anything to check before importing it (tools to " +
              "fill in, variables to set).",
          ),
        replaces: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "To change one of the user's custom automations instead of adding one: its id, its key (custom:<id>) or " +
              "its exact name. Send the whole new version (everything you didn't mean to change, as it is now): the " +
              "user sees the difference and applies it in place. Not for built-in automations, which have settings " +
              "instead. Leave it out for a new automation.",
          ),
        actor: actorField,
      },
    },
    (args) =>
      run(() => {
        const draft = services.customAutomations.draft(
          { automation: args.automation, note: args.note ?? "", ...(args.replaces ? { replaces: args.replaces } : {}) },
          actor(args.actor),
        );
        const { bundle } = draft;
        const target = draft.replaces ? services.customAutomations.get(draft.replaces) : null;
        const lines = target
          ? [
              `Proposed a change to "${target.name}". Nothing has changed yet: the user must open the draft, read the ` +
                "difference and apply it. Applying changes the automation in place: it keeps its id, its switches " +
                "(Off, Preview or On), where it runs and its run history.",
              `Review page: ${boardUrl(ctx)}${automationDraftPath(draft.id)}`,
              `It expires ${draft.expiresAt.slice(0, 10)} unless applied.`,
            ]
          : [
              `Drafted "${bundle.name}". Nothing is saved or running yet: the user must open the draft, review it and ` +
                "import it. It comes in in Preview: it records what it would do and does none of it (a check script " +
                "still runs for real) until the user turns it on.",
              `Import page: ${boardUrl(ctx)}${automationDraftPath(draft.id)}`,
              `It expires ${draft.expiresAt.slice(0, 10)} unless imported.`,
            ];
        if (actionScripts(bundle.action).length > 0) {
          lines.push(
            "It runs a script on the user's machine, so they must read it and confirm the script on the review page.",
          );
        } else if (bundle.action.kind === "shell") {
          lines.push("It runs a command on the user's machine, so they must read it before importing it.");
        }
        if (bundle.slots.length > 0) {
          lines.push(
            target
              ? `Tool slots keep the user's tools when their name is unchanged; the user fills new ones: ${bundle.slots.map((s) => s.label).join(", ")}.`
              : `The user fills these tool slots with their own MCP tools when importing: ${bundle.slots.map((s) => s.label).join(", ")}.`,
          );
        }
        const missing = missingVariables(services, draft);
        if (missing.length > 0) {
          lines.push(
            "Variables it reads that have no value, so it skips those projects until the user sets them (Settings → " +
              "Sail → Limits & safety → Variables, board-wide or for that project):",
            ...missing,
          );
        }
        lines.push(
          target
            ? "Tell the user the change is waiting for them to review, with the link."
            : "Tell the user it is waiting for them, with the link.",
        );
        return textResult(lines.join("\n"));
      }),
  );
};
