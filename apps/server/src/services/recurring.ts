import {
  SAIL_RECURRING,
  localStamp,
  nextDue,
  type CreateRecurringRuleInput,
  type RecurringRule,
  type RecurringRuleView,
  type UpdateRecurringRuleInput,
} from "@repo/contracts";
import { randomUUID } from "node:crypto";
import { nowIso } from "../db/database.ts";
import { AppError, notFound } from "../errors.ts";
import type { Core } from "./core.ts";
import type { ProjectsService, TasksService, TemplatesService } from "./types.ts";

/** What the Recurring tasks automation records about a slot it dealt with. */
export interface RecurringHandled {
  /** The slot, a `localStamp`; the rule won't look for slots up to here again. */
  dueAt: string;
  /** The task created for it, if any. */
  taskId?: string;
}

/** The dedupe key of a rule's slot (a `localStamp`): the same time on a clock keeps one key whatever the zone. */
export const recurringSlotKey = (ruleId: string, dueAt: string): string => `recurring:${ruleId}:${dueAt}`;

/** The rules of the Recurring tasks automation, per project (docs/features/sail.md). Edited by the user only. */
export interface RecurringService {
  /** A project's rules, oldest first, with when each is next due. */
  list(projectId: string): RecurringRuleView[];
  get(id: string): RecurringRule;
  /** Throws NOT_FOUND for an unknown project or template, VALIDATION for one the project can't use, CONFLICT for a name taken. */
  create(projectId: string, input: CreateRecurringRuleInput): RecurringRuleView;
  /**
   * Switching a rule on, or changing its schedule, starts it from now: slots that passed meanwhile are not caught up.
   */
  update(id: string, input: UpdateRecurringRuleInput): RecurringRuleView;
  delete(id: string): void;
  /**
   * Starts the enabled rules of these projects from now, so slots that passed while the automation was off or
   * Sail paused aren't caught up. Only downtime of the board itself gets a catch-up.
   */
  restart(projectIds: readonly string[]): void;
  /**
   * Starts every rule from now on a clock that just went to another zone, forwards or back. A slot that was dealt with
   * and comes round again on the new clock stays dealt with.
   */
  clockMoved(): void;
  /** Records that the automation dealt with a slot (created a task, skipped it or failed), so the next one is after it. */
  handled(id: string, done: RecurringHandled): void;
}

export function createRecurringService(
  core: Core,
  deps: { projects: ProjectsService; templates: TemplatesService; tasks: TasksService },
): RecurringService {
  const { repos } = core;

  /** The rule as the API returns it. */
  const viewOf = (rule: RecurringRule): RecurringRuleView => {
    let lastTask: RecurringRuleView["lastTask"] = null;
    if (rule.lastTaskId) {
      try {
        const task = deps.tasks.summary(rule.lastTaskId);
        lastTask = {
          number: task.number,
          numberPrefix: task.numberPrefix ?? "",
          status: task.status,
          archived: task.archivedAt !== null,
        };
      } catch {
        // Deleted since: the rule's last_task_id is cleared by the database, so this is a race at most.
      }
    }
    return { ...rule, nextDueAt: nextDue(rule.schedule, rule.lastDueAt)?.toISOString() ?? null, lastTask };
  };

  const get = (id: string): RecurringRule => {
    const rule = repos.sailRecurring.get(id);
    if (!rule) throw notFound("Recurring rule", id);
    return rule;
  };

  /** The template must be one the project can use, and give the tasks a title. */
  const assertTemplate = (templateId: string, projectId: string) => {
    const template = deps.templates.get(templateId);
    if (template.projectId !== null && template.projectId !== projectId) {
      throw new AppError("VALIDATION", `Template "${template.name}" belongs to another project`);
    }
    if (!template.titlePattern.trim()) {
      throw new AppError(
        "VALIDATION",
        `Template "${template.name}" has no title pattern, so the tasks it makes would have no title`,
      );
    }
  };

  const assertNameFree = (projectId: string, name: string, selfId?: string) => {
    const taken = repos.sailRecurring.byName(projectId, name);
    if (taken && taken.id !== selfId) {
      throw new AppError("CONFLICT", `This project already has a recurring rule called "${taken.name}"`);
    }
  };

  return {
    list: (projectId) => repos.sailRecurring.forProject(deps.projects.get(projectId).id).map(viewOf),

    get,

    create(projectId, input) {
      return core.write((fx) => {
        const project = deps.projects.get(projectId);
        assertTemplate(input.templateId, project.id);
        assertNameFree(project.id, input.name);
        const now = nowIso();
        const rule: RecurringRule = {
          id: randomUUID(),
          projectId: project.id,
          name: input.name,
          templateId: input.templateId,
          schedule: input.schedule,
          flagSail: input.flagSail ?? false,
          enabled: input.enabled ?? true,
          lastDueAt: localStamp(new Date()),
          lastTaskId: null,
          createdAt: now,
          updatedAt: now,
        };
        repos.sailRecurring.insert(rule);
        fx.sail();
        return viewOf(rule);
      });
    },

    update(id, input) {
      return core.write((fx) => {
        const current = get(id);
        const templateId = input.templateId ?? current.templateId;
        if (input.templateId !== undefined) assertTemplate(input.templateId, current.projectId);
        const name = input.name ?? current.name;
        if (name !== current.name) assertNameFree(current.projectId, name, id);
        const schedule = input.schedule ?? current.schedule;
        const enabled = input.enabled ?? current.enabled;
        const now = nowIso();
        const next: RecurringRule = {
          ...current,
          name,
          templateId,
          schedule,
          flagSail: input.flagSail ?? current.flagSail,
          enabled,
          // Slots that passed while the rule was off, or under another schedule, aren't owed.
          lastDueAt:
            (enabled && !current.enabled) || JSON.stringify(schedule) !== JSON.stringify(current.schedule)
              ? localStamp(new Date())
              : current.lastDueAt,
          updatedAt: now,
        };
        repos.sailRecurring.update(next);
        fx.sail();
        return viewOf(next);
      });
    },

    delete(id) {
      core.write((fx) => {
        get(id);
        repos.sailRecurring.delete(id);
        fx.sail();
      });
    },

    restart(projectIds) {
      core.write((fx) => {
        const stamp = localStamp(new Date());
        for (const projectId of projectIds) {
          for (const rule of repos.sailRecurring.forProject(projectId)) {
            if (!rule.enabled || rule.lastDueAt >= stamp) continue;
            repos.sailRecurring.update({ ...rule, lastDueAt: stamp, updatedAt: nowIso() });
          }
        }
        fx.sail();
      });
    },

    clockMoved() {
      core.write((fx) => {
        const now = localStamp(new Date());
        for (const rule of repos.sailRecurring.all()) {
          const handled = (stamp: string) =>
            repos.sailRuns.exists(SAIL_RECURRING, recurringSlotKey(rule.id, stamp), false);
          let lastDueAt = now;
          // Going west leaves slots ahead that already ran. Their keys would keep them from running twice, but a
          // marker before them would show the rule as due all the while.
          if (rule.lastDueAt > now) {
            if (handled(rule.lastDueAt)) lastDueAt = rule.lastDueAt;
            let slot = nextDue(rule.schedule, now);
            while (slot && localStamp(slot) <= rule.lastDueAt) {
              const stamp = localStamp(slot);
              if (stamp > lastDueAt && handled(stamp)) lastDueAt = stamp;
              slot = nextDue(rule.schedule, stamp);
            }
          }
          if (lastDueAt !== rule.lastDueAt) repos.sailRecurring.update({ ...rule, lastDueAt, updatedAt: nowIso() });
        }
        fx.sail();
      });
    },

    handled(id, done) {
      core.write((fx) => {
        const current = repos.sailRecurring.get(id);
        if (!current) return;
        // Never backwards: a slot handled late must not reopen the ones after it.
        const lastDueAt = done.dueAt > current.lastDueAt ? done.dueAt : current.lastDueAt;
        repos.sailRecurring.update({
          ...current,
          lastDueAt,
          lastTaskId: done.taskId ?? current.lastTaskId,
          updatedAt: nowIso(),
        });
        fx.sail();
      });
    },
  };
}
