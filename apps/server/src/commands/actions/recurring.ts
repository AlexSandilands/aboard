import {
  describeSchedule,
  isoDate,
  RecurringSchedule,
  taskLabel,
  WEEKDAY_NAMES,
  type CommandArgs,
  type RecurringRuleView,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import { projectNamed } from "../projects.ts";
import { columns, inTime, lines } from "../text.ts";
import { action } from "../types.ts";

// The rules that make tasks on a schedule (docs/features/sail.md#recurring-rules-api).

interface ListedRule {
  rule: RecurringRuleView;
  project: string;
}

const rulesOf = (services: Services, projectId?: string): ListedRule[] =>
  services.projects
    .list()
    .filter((project) => projectId === undefined || project.id === projectId)
    .flatMap((project) => services.recurring.list(project.id).map((rule) => ({ rule, project: project.title })));

const named = (services: Services, ref: string): ListedRule[] => {
  const all = rulesOf(services);
  const byId = all.filter(({ rule }) => rule.id === ref);
  return byId.length > 0 ? byId : all.filter(({ rule }) => rule.name.toLowerCase() === ref.toLowerCase());
};

function ruleNamed(services: Services, ref: string): ListedRule {
  const [found, ...others] = named(services, ref);
  if (others.length > 0) {
    const each = [found!, ...others].map(({ rule, project }) => `${rule.id} in ${project}`).join(", ");
    throw new AppError("VALIDATION", `${others.length + 1} rules are called ${ref}. Pass the id of one: ${each}`);
  }
  if (!found) throw new AppError("NOT_FOUND", `There is no rule ${ref}. \`recurring list\` has them`);
  return found;
}

type Times = Pick<CommandArgs<"recurring edit">, "on" | "every" | "from" | "at">;

/** The schedule these words make, on top of the one there is. Null when none of them says anything of it. */
function scheduleOf({ on, every, from, at }: Times, now: RecurringSchedule | null): RecurringSchedule | null {
  if (on === undefined && every === undefined && from === undefined && at === undefined) return null;
  if (on && every !== undefined) throw new AppError("VALIDATION", "Give days of the week or --every, not both");
  const time = at ?? now?.time;
  if (!time) throw new AppError("VALIDATION", "Say when, with --at 09:00");
  const days = on?.map((day) => WEEKDAY_NAMES.findIndex((name) => name.toLowerCase() === day));
  const weekly = days ?? (every === undefined && now?.kind === "weekly" ? now.days : undefined);
  const everyDays = every ?? (now?.kind === "every" ? now.everyDays : undefined);
  if (weekly && from !== undefined) throw new AppError("VALIDATION", "--from goes with --every");
  if (!weekly && everyDays === undefined) {
    throw new AppError("VALIDATION", "Say which days, with --on monday or --every 14");
  }
  const parsed = RecurringSchedule.safeParse(
    weekly
      ? { kind: "weekly", days: weekly, time }
      : {
          kind: "every",
          everyDays,
          startDate: from ?? (now?.kind === "every" ? now.startDate : isoDate(new Date())),
          time,
        },
  );
  if (!parsed.success) throw new AppError("VALIDATION", parsed.error.issues.map((i) => i.message).join("; "));
  return parsed.data;
}

const whenText = ({ enabled, nextDueAt }: RecurringRuleView): string =>
  !enabled
    ? "off"
    : nextDueAt === null
      ? "not due"
      : Date.parse(nextDueAt) <= Date.now()
        ? "due now"
        : `next ${inTime(nextDueAt)}`;

const savedText = ({ rule, project }: ListedRule): string =>
  lines(
    `${rule.name} in ${project}: ${describeSchedule(rule.schedule)}, ${whenText(rule)}.`,
    `It makes “${rule.taskTitle}”${rule.flagSail ? ", flagged for Sail" : ", in Backlog"}.`,
  );

export const recurringActions = [
  action("recurring list", {
    run: ({ projectId }, { services }) => ({ rules: rulesOf(services, projectId) }),
    text: ({ rules }) =>
      rules.length === 0
        ? "No rule makes tasks yet. `recurring add` adds one."
        : columns(
            rules.map(({ rule, project }) => [
              rule.name,
              project,
              describeSchedule(rule.schedule),
              whenText(rule),
              rule.lastTask ? `last made ${taskLabel(rule.lastTask)}` : "",
              rule.id,
            ]),
          ),
  }),

  action("recurring add", {
    run: ({ name, projectId, title, details, labels, sail, ...times }, { services }) => {
      const schedule = scheduleOf(times, null);
      if (!schedule)
        throw new AppError("VALIDATION", "Say when it makes one: --on monday or --every 14, and --at 09:00");
      const project = projectNamed(services, projectId);
      const rule = services.recurring.create(project.id, {
        name,
        taskTitle: title,
        schedule,
        ...(details === undefined ? {} : { details }),
        ...(labels === undefined ? {} : { labels }),
        ...(sail === undefined ? {} : { flagSail: sail }),
      });
      return { rule, project: project.title };
    },
    text: savedText,
  }),

  action("recurring edit", {
    isOn: ({ rule }, services) => named(services, rule).length > 0,
    run: ({ rule: ref, switch: turned, name, title, details, labels, sail, ...times }, { services }) => {
      const { rule, project } = ruleNamed(services, ref);
      const schedule = scheduleOf(times, rule.schedule);
      const patch = {
        ...(name === undefined ? {} : { name }),
        ...(title === undefined ? {} : { taskTitle: title }),
        ...(details === undefined ? {} : { details }),
        ...(labels === undefined ? {} : { labels }),
        ...(schedule === null ? {} : { schedule }),
        ...(sail === undefined ? {} : { flagSail: sail }),
        ...(turned === undefined ? {} : { enabled: turned === "on" }),
      };
      if (Object.keys(patch).length === 0) throw new AppError("VALIDATION", "Say what to change");
      return { rule: services.recurring.update(rule.id, patch), project };
    },
    text: savedText,
  }),

  action("recurring delete", {
    isOn: ({ rule }, services) => named(services, rule).length > 0,
    run: ({ rule: ref }, { services }) => {
      const { rule, project } = ruleNamed(services, ref);
      services.recurring.delete(rule.id);
      return { deleted: { id: rule.id, name: rule.name }, project };
    },
    text: ({ deleted, project }) => `Deleted ${deleted.name} in ${project}. The tasks it made stay.`,
  }),
];
