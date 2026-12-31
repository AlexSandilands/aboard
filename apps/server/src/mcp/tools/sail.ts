import {
  SAIL_FIX_PRS,
  SAIL_REVIEW_PRS,
  REVIEW_ROUNDS_USED_UP,
  canRetryRun,
  FIX_GAVE_UP_KEY_PREFIX,
  taskField,
  actorField,
} from "@repo/contracts";
import { z } from "zod";
import { AppError } from "../../errors.ts";
import { FRESH_BUDGETS_PER_PR, freshBudgetRefusal } from "../../sail/automations/fixPrs.ts";
import { pauseEnds, pauseLines } from "../../sail/pauseText.ts";
import { run, taskResult, type ToolRegistrar } from "../shared.ts";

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
      "the user's own MCP servers (agent only; never name a server in the prompt; it runs on the provider " +
      "that has the server, so never set mcpProvider). A prompt reads " +
      "{{task.title}}, {{task.number}}, {{task.id}}, {{task.status}}, {{pr.url}}, {{project.name}}, " +
      "{{project.path}}, {{project.repo_url}}, {{automation.name}} and {{inputs.<name>}}; " +
      "a command or script reads them as environment variables " +
      "or JSON on stdin, never as {{...}}.",
  );

/**
 * retry_sail_run, which lifts no limit but one (the engine decides whether there is still work, under the user's
 * switches, pause and limits; retrying Review PRs' "rounds used up" notice allows the PR one more review round, which its
 * description says to do only when the user asks, and retrying Fix PRs' "gave up" notice gives that budget a fresh
 * start, at most FRESH_BUDGETS_PER_PR times). It doesn't switch Sail on or change what it may do; draft_automation is in
 * tools/automations.ts.
 */
export const registerSailTools: ToolRegistrar = (server, { services, ctx, actor, passedOn }) => {
  server.registerTool(
    "retry_sail_run",
    {
      title: "Retry a task's failed Sail run",
      description:
        "Let Sail try a task's failed or skipped run again, such as a PR review or a start that a board restart " +
        "interrupted (get_task shows it under attention or in its Logbook). Clears its attention flag; on its next " +
        "pass, within a minute, the automation acts again if there is still work, under the user's switches, pause and " +
        "limits. An automation that paused itself in the project after failing there takes nothing up until its pause " +
        "lifts or the user resumes it; the result says so, with why, also when there is no run to retry, and asking " +
        "again changes nothing. Rounds and " +
        "attempts no longer count the retried run. Use it instead of pushing an empty commit to " +
        "re-trigger a review. Retry a run once its cause is gone: one that fails the same way again wastes a run. " +
        "Retrying Review PRs' notice that a PR changed after its last review round allows that PR one more review: do " +
        "that only when the user asks for it. Fix PRs' notices " +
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
        const isWanted = (key: string) => !wanted || key === wanted || titles.get(key)?.toLowerCase() === wanted;
        const all = services.sail.runsForTask(taskId).filter((r) => !r.dryRun);
        // Retrying one of these spends one of the PR's fresh budgets, so it is never the default pick.
        const isNotice = (r: (typeof all)[number]) =>
          r.automation === SAIL_FIX_PRS && r.dedupeKey.startsWith(FIX_GAVE_UP_KEY_PREFIX);
        const runs = args.freshBudget ? all.filter(isNotice) : all.filter((r) => isWanted(r.automation));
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
          r.automation === SAIL_REVIEW_PRS && r.output?.[REVIEW_ROUNDS_USED_UP] === true;
        // The newest notice whose budget still has a fresh start to give; with none, the newest one's refusal says why.
        const target = args.freshBudget
          ? (retryable.find((r) => freshBudgetRefusal(r, all) === null) ?? null)
          : (retryable.find((r) => !grantsReview(r)) ?? retryable[0] ?? null);
        if (!target && args.freshBudget && retryable[0]) {
          throw new AppError("CONFLICT", freshBudgetRefusal(retryable[0], all)!);
        }
        if (!target) {
          // An agent that asks why nothing runs often has no run to retry: the pause is why, so it is said here too.
          const paused = pauseLines(services, services.tasks.summary(taskId).projectId, (key) =>
            args.freshBudget ? key === SAIL_FIX_PRS : isWanted(key),
          )
            .map((line) => `\n${line}`)
            .join("");
          if (args.freshBudget) {
            throw new AppError(
              "NOT_FOUND",
              `Fix PRs hasn't given up on this task's PR, so there is no budget to renew.${paused}`,
            );
          }
          const which = args.automation ? `${args.automation} ` : "";
          const notice = runs.some((r) => isNotice(r) && canRetryRun(r, all))
            ? " Fix PRs gave up on its PR: pass freshBudget: true to give it a fresh budget, if what is left is worth it."
            : "";
          throw new AppError(
            "NOT_FOUND",
            `This task has no failed or skipped ${which}Sail run to retry, so nothing was asked of Sail.${notice}${paused}`,
          );
        }
        const retried = services.sail.retry(target.id, actor(args.actor));
        const title = titles.get(retried.automation) ?? retried.automation;
        const projectId = retried.projectId ?? services.tasks.summary(taskId).projectId;
        const pause = services.sail.autoPausesIn(projectId).find((p) => p.automation === retried.automation);
        return taskResult(
          ctx,
          taskId,
          pause
            ? `Asked ${title} to try again (${target.summary}), but nothing happens yet: ${title} paused itself in this ` +
                `project after failing there. ${pauseEnds(pause)}. The retry waits until then, so don't ask again. ` +
                `Why it paused: ${pause.reason}`
            : `Asked ${title} to try again (${target.summary}). Its next pass acts if there is still work; ` +
                "follow it in the task's Logbook.",
          { passedOn },
        );
      }),
  );
};
