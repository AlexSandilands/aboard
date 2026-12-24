import {
  taskLabel,
  SAIL_RECURRING,
  latestDue,
  localStamp,
  renderRuleText,
  type RecurringRule,
  type TaskSummary,
} from "@repo/contracts";
import { z } from "zod";
import { recurringSlotKey } from "../../services/recurring.ts";
import type { Services } from "../../services/types.ts";
import { defineAutomation, type Candidate } from "../types.ts";

export { SAIL_RECURRING };

interface RecurringData {
  ruleId: string;
  /** The slot, a local wall-clock stamp: the same time on a clock keeps one key whatever the zone. */
  dueAt: string;
}

/** The plan of a task Sail is to start: what to do is in its details. */
const RULE_PLAN = { phases: [{ title: "Do it", steps: [{ title: "Do what the details say" }] }] };

/** The task the rule made last, while it is still open: not Done (so not closed either) and not archived. */
const openTaskOf = (services: Services, rule: RecurringRule): TaskSummary | null => {
  if (!rule.lastTaskId) return null;
  try {
    const task = services.tasks.summary(rule.lastTaskId);
    return task.archivedAt === null && task.status !== "done" ? task : null;
  } catch {
    return null;
  }
};

/**
 * Makes a task on a schedule, per project, with no agent: weekly dependency bumps, an audit, a docs check. The rules are in `sail_recurring` (edited in Settings → Automations → Recurring tasks, every
 * project's or one picked there); a rule that is enabled runs, as the automation has no switch of its own.
 *
 * Each slot has its own dedupe key. A rule that was due while the board was off gets one task for the latest slot,
 * not one per missed slot. A slot that finds the rule's last task still open is skipped (and logged), so a chore
 * nobody has done doesn't pile up.
 */
export const recurring = defineAutomation({
  key: SAIL_RECURRING,
  title: "Recurring tasks",
  description: "Creates a task on a schedule, such as a weekly dependency bump or audit.",
  needsAgent: false,
  group: "upkeep",
  // Its candidates are per project, with no task, so no epic can hold one.
  epicScope: false,
  // Each rule has its own switch; a rule that is on runs.
  alwaysOn: true,
  schema: z.object({}),
  fields: [],
  defaults: {},
  check: ({ services, projects, now }) =>
    projects.flatMap(({ project }): Candidate[] =>
      services.recurring.list(project.id).flatMap((rule): Candidate[] => {
        if (!rule.enabled) return [];
        const due = latestDue(rule.schedule, now, rule.lastDueAt);
        if (!due) return [];
        const dueAt = localStamp(due);
        const open = openTaskOf(services, rule);
        return [
          {
            dedupeKey: recurringSlotKey(rule.id, dueAt),
            summary: open
              ? `skip recurring rule "${rule.name}": ${taskLabel(open)} is still open`
              : `create a task from recurring rule "${rule.name}"`,
            projectId: project.id,
            data: { ruleId: rule.id, dueAt } satisfies RecurringData,
          },
        ];
      }),
    ),
  act: (candidate, { services, actor }) => {
    const { ruleId, dueAt } = candidate.data as RecurringData;
    let rule: RecurringRule;
    try {
      rule = services.recurring.get(ruleId);
    } catch {
      return { status: "skipped", summary: "The recurring rule was deleted" };
    }
    // The slot is dealt with whatever happens next, so a failure doesn't leave it pending.
    try {
      const open = openTaskOf(services, rule);
      if (open) {
        services.recurring.handled(rule.id, { dueAt });
        return { status: "skipped", summary: `Skipped "${rule.name}": ${taskLabel(open)} is still open` };
      }
      const context = { date: new Date(), project: services.projects.get(rule.projectId).title };
      const task = services.tasks.create({
        projectId: rule.projectId,
        title: renderRuleText(rule.taskTitle, context),
        description: renderRuleText(rule.details, context),
        labels: rule.labels,
        // Sail starts only Planned tasks, and those need a plan.
        ...(rule.flagSail ? { status: "planned", plan: RULE_PLAN, sail: true } : { status: "backlog" }),
        actor,
      });
      services.tasks.addNote(task.id, `Created by Sail from recurring rule ${rule.name}`, actor);
      services.recurring.handled(rule.id, { dueAt, taskId: task.id });
      return { summary: `Created ${taskLabel(task)} from "${rule.name}"` };
    } catch (error) {
      services.recurring.handled(rule.id, { dueAt });
      throw error;
    }
  },
});
