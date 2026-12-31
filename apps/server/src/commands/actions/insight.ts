import {
  AGENT_HARNESSES,
  AgentHarness,
  cacheReadShare,
  normalizeLabel,
  type NotificationKind,
  type StatsBreakdown,
  type StatsPeriod,
  type StatsSeries,
  taskLabel,
  type TaskUsageRow,
  totalTokens,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { projectNamed } from "../projects.ts";
import { ago, columns, facts, inTime, lines, plural, toType } from "../text.ts";
import { action, type CommandOn } from "../types.ts";

// What the board tells its owner: notifications, stats, usage and plan limits. Labels are here as they are counted.

const DEFAULT_WEEKS = 12;
const NOTIFICATIONS_SHOWN = 20;
/** Enough to tell the start of one's id from the start of several. */
const MATCHES_READ = 20;

/** What tells the owner of something an agent did in their name: an agent doesn't put it out of their sight. */
const OWNERS_TO_READ: readonly NotificationKind[] = ["yes_passed_on"];

/** The series of the kinds of tokens there are, which make up all of them (docs/features/stats.md#series). */
const TOKENS = ["tokens.input", "tokens.output", "tokens.cache_read", "tokens.cache_write"];

const count = (n: number): string =>
  n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : String(Math.round(n));
const dollars = (n: number): string => `$${n.toFixed(2)}`;

function duration(ms: number): string {
  const minutes = ms / 60_000;
  if (minutes < 90) return `${Math.round(minutes)} min`;
  return minutes < 48 * 60 ? `${(minutes / 60).toFixed(1)} hours` : `${(minutes / 1440).toFixed(1)} days`;
}

function amount(unit: StatsSeries["unit"], value: number | null): string {
  if (value === null) return "none";
  if (unit === "ms") return duration(value);
  if (unit === "usd") return dollars(value);
  return unit === "ratio" ? value.toFixed(1) : count(value);
}

/** The series a summary shows, by the names the server gives them (docs/features/stats.md#series). */
const SHOWN: ReadonlyArray<readonly [key: string, label: string]> = [
  ["tasks_created", "Tasks created"],
  ["tasks_completed", "Tasks finished"],
  ["cycle_time.in_progress_to_done", "From started to done"],
  ["cycle_time.created_to_done", "From created to done"],
  ["prs_merged", "Pull requests merged"],
  ["agent_sessions_started", "Agent sessions"],
  ["review_rounds_per_task", "Review rounds for each task"],
  ["sail.runs", "Sail's runs"],
  ["cost_usd.estimated", "Agents' tokens, at API prices"],
];

const weekly = async (on: CommandOn, weeks: string | undefined, projects: readonly string[] | undefined) => {
  const ids = (projects ?? []).map((ref) => projectNamed(on.services, ref).id);
  const stats = await on.services.stats.weekly(Number(weeks ?? DEFAULT_WEEKS) as StatsPeriod, ids);
  // What is stored is answered at once, and the machines are asked for what is newer.
  const readingMachines = on.ctx.integrations.activity.freshen(ids.length > 0 ? ids : null);
  return { ...stats, readingMachines };
};

const period = ({ weeks, projects }: { weeks: number; projects: ReadonlyArray<{ title: string }> }): string =>
  `${weeks === 1 ? "The last 7 days" : `The last ${weeks} weeks`}${projects.length > 0 ? ` of ${projects.map((p) => p.title).join(", ")}` : ""}`;

const newer = (reading: boolean): string | false =>
  reading && "The machines are being asked for what is newer. Run this again in a minute for all of it.";

/** The largest of a breakdown, with the rest in one line. */
function largest({ unit, items }: StatsBreakdown, name: (key: string) => string, most = 8): string {
  const all = items.filter((item) => item.total > 0);
  const rest = all.slice(most).reduce((sum, item) => sum + item.total, 0);
  return columns([
    ...all
      .slice(0, most)
      .map((item) => [`  ${item.key === null ? "Not known" : name(item.key)}`, amount(unit, item.total)]),
    ...(rest > 0 ? [["  The others", amount(unit, rest)]] : []),
  ]);
}

const harnessLabel = (key: string): string => {
  const harness = AgentHarness.safeParse(key);
  return harness.success ? AGENT_HARNESSES[harness.data].label : key === "t3" ? "T3 Code" : key;
};

const rowText = (row: TaskUsageRow): string[] => [
  `  ${row.label ?? row.threadTitle ?? row.purpose ?? harnessLabel(row.harness)}`,
  [...new Set(row.models.map((m) => m.model ?? "a model it doesn't name"))].join(", "),
  row.untracked ? "not counted" : `${count(totalTokens(row.tokens))} tokens`,
  row.costUsd === null ? "" : dollars(row.costUsd),
];

export const insightActions = [
  action("notifications list", {
    run: ({ unread, kind, limit }, { services }) => {
      return services.notifications.list({
        ...(kind === undefined ? {} : { kind }),
        ...(unread ? { unread } : {}),
        limit: limit ?? NOTIFICATIONS_SHOWN,
      });
    },
    text: ({ items, unread }, on) =>
      lines(
        items.length === 0 && "Nothing to show.",
        ...items.map((n) =>
          lines(
            `${n.readAt === null ? "*" : " "} ${n.id.slice(0, 8)}  ${n.title}, ${ago(n.createdAt)}`,
            n.body && `    ${n.body.replaceAll(/\s+/g, " ")}`,
          ),
        ),
        unread > 0 && `\n${unread} unread (*). ${toType(on, "notifications read --all")} marks them all read.`,
      ),
  }),

  action("notifications read", {
    run: ({ ids, task, all }, { services, caller }) => {
      const given = [ids !== undefined && ids.length > 0, task !== undefined, all === true].filter(Boolean).length;
      if (given !== 1)
        throw new AppError("VALIDATION", "Name some notifications, or a task with --task, or give --all");
      const { notifications } = services;
      const kept = caller?.agent ? OWNERS_TO_READ : [];
      const taskId = task === undefined ? null : services.tasks.resolveId(task);
      if (all || taskId !== null) {
        return {
          read: taskId === null ? notifications.markAllRead(kept) : notifications.markTaskRead(taskId, kept),
          left: notifications.unreadOf(kept, taskId),
        };
      }
      // All of them found before any is marked.
      const found = ids!.map((typed) => {
        const matches = notifications.list({ idStart: typed.toLowerCase(), limit: MATCHES_READ }).items;
        if (matches.length === 1) return matches[0]!;
        throw new AppError(
          matches.length === 0 ? "NOT_FOUND" : "CONFLICT",
          matches.length === 0
            ? `There is no notification ${typed}`
            : `${matches.length < MATCHES_READ ? matches.length : "Many"} notifications start with ${typed}. Give more of its id`,
        );
      });
      const unread = [...new Map(found.map((n) => [n.id, n])).values()].filter((n) => n.readAt === null);
      const open = unread.filter((n) => !kept.includes(n.kind));
      for (const { id } of open) notifications.markRead(id);
      return { read: open.length, left: unread.length - open.length };
    },
    text: ({ read, left }) =>
      lines(
        read > 0 ? `Marked ${plural(read, "notification")} read.` : left === 0 && "They were read already.",
        left > 0 &&
          `Left ${plural(left, "notification")} unread: what was done with your yes is for you to read, not for an agent to clear.`,
      ),
  }),

  action("stats", {
    run: ({ weeks, projects }, on) => weekly(on, weeks, projects),
    text: (stats) =>
      lines(
        `${period(stats)}, against as long before:`,
        columns(
          SHOWN.flatMap(([key, label]) => {
            const series = stats.series[key];
            return series
              ? [[`  ${label}`, amount(series.unit, series.total), `was ${amount(series.unit, series.previousTotal)}`]]
              : [];
          }),
        ),
        ...stats.notes,
        newer(stats.readingMachines),
        "`stats --json` has every series, by week.",
      ),
  }),

  action("usage", {
    run: async ({ task, weeks, projects }, on) => {
      const { services } = on;
      if (task === undefined) {
        const { series, breakdowns, ...rest } = await weekly(on, weeks, projects);
        const ofUsage = (name: string): boolean => /^(?:tokens|cost_)/.test(name);
        return {
          task: null,
          usage: null,
          period: {
            weeks: rest.weeks,
            from: rest.from,
            to: rest.to,
            projects: rest.projects,
            readingMachines: rest.readingMachines,
            series: Object.fromEntries(Object.entries(series).filter(([name]) => ofUsage(name))),
            breakdowns: Object.fromEntries(Object.entries(breakdowns).filter(([name]) => ofUsage(name))),
          },
        };
      }
      if (weeks !== undefined || projects !== undefined) {
        throw new AppError("VALIDATION", "A task's usage is all there is of it. Leave out --weeks and --project");
      }
      const summary = services.tasks.summary(services.tasks.resolveId(task));
      return {
        task: { id: summary.id, label: taskLabel(summary), title: summary.title },
        usage: services.usage.taskUsage(summary.id),
        period: null,
      };
    },
    text: ({ task, usage, period: over }) => {
      if (over) {
        const total = (...keys: string[]): string => {
          const all = keys.flatMap((key) => over.series[key] ?? []);
          const sum = (of: "total" | "previousTotal"): string => {
            const known = all.flatMap((series) => series[of] ?? []);
            return amount(all[0]!.unit, known.length === 0 ? null : known.reduce((a, b) => a + b, 0));
          };
          return all.length > 0 ? `${sum("total")} (${sum("previousTotal")} in as long before)` : "none";
        };
        const by = (title: string, key: string, name: (key: string) => string = (k) => k) => {
          const breakdown = over.breakdowns[key];
          return breakdown?.items.some((i) => i.total > 0) && lines(`\n${title}:`, largest(breakdown, name));
        };
        return lines(
          `${period(over)}:`,
          facts([
            ["  Tokens", total(...TOKENS)],
            ["  At API prices", total("cost_usd.estimated")],
          ]),
          by("By model", "cost_by_model"),
          by("By program", "cost_by_harness", harnessLabel),
          by("By task", "cost_by_task", (number) => `#${number}`),
          newer(over.readingMachines) && `\n${newer(over.readingMachines) as string}`,
        );
      }
      if (!usage || usage.rows.length === 0) return `Nothing has been counted for ${task.label} ${task.title} yet.`;
      const share = cacheReadShare(usage.tokens);
      return lines(
        `${task.label} ${task.title}`,
        `${count(totalTokens(usage.tokens))} tokens${share === null ? "" : `, ${Math.round(share * 100)}% of what went in from the cache`}${usage.costUsd === null ? "" : `, ${dollars(usage.costUsd)} at API prices`}`,
        columns(usage.rows.map(rowText)),
        usage.unpricedTokens > 0 && `${count(usage.unpricedTokens)} tokens are of models with no known price.`,
      );
    },
  }),

  action("limits", {
    run: ({ refresh }, { ctx }) => ctx.integrations.providerLimits(refresh ?? false),
    text: ({ providers }) =>
      providers.length === 0
        ? "No provider is switched on."
        : providers
            .map((p) =>
              lines(
                `${AGENT_HARNESSES[p.provider].label}, checked ${ago(p.checkedAt)}`,
                p.message && `  ${p.message}`,
                p.windows.length > 0 &&
                  columns(
                    p.windows.map((w) => [
                      `  ${[w.group, w.label].filter(Boolean).join(", ")}`,
                      `${Math.round(w.usedPercent)}% used`,
                      [w.resetsAt && `starts over ${inTime(w.resetsAt)}`, w.note].filter(Boolean).join(". "),
                    ]),
                  ),
              ),
            )
            .join("\n\n"),
  }),

  action("labels list", {
    run: (_args, { services }) => services.labels.usage(),
    text: (labels) =>
      labels.length === 0
        ? "No task has a label."
        : columns(labels.map((l) => [l.name, plural(l.count, "task"), l.hue === null ? "" : `colour ${l.hue}`])),
  }),

  action("labels colour", {
    run: ({ label, hue }, { services }) => {
      const name = normalizeLabel(label);
      if (!name) throw new AppError("VALIDATION", `"${label}" is no label`);
      if (hue === null) services.labels.clearColor(name);
      else services.labels.setColor(name, hue);
      return { label: name, hue };
    },
    text: ({ label, hue }) =>
      hue === null ? `${label} has the colour it gets by itself again.` : `${label} has the colour ${hue} now.`,
  }),
];
