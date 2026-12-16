import {
  SailRunOutcome,
  KEPT_REASON_TEXT,
  RETIRED_AUTOMATION_TITLES,
  type SailAutomationPart,
  type SailRun,
  type SailRunFilter,
  type DeleteSailRunsResult,
  type TaskLink,
} from "@repo/contracts";
import { z } from "zod";

/** The time presets of the history page's filter, in the order they're offered. `custom` takes `since` and `until`. */
export const RUN_RANGES = [
  { value: "all", label: "All time" },
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "custom", label: "Custom range" },
] as const;
export type RunRange = (typeof RUN_RANGES)[number]["value"];

const PRESET_MS: Record<"24h" | "7d" | "30d", number> = {
  "24h": 24 * 60 * 60_000,
  "7d": 7 * 24 * 60 * 60_000,
  "30d": 30 * 24 * 60 * 60_000,
};

/** The outcome chips of the history page, in the order they're offered; none is any outcome. */
export const RUN_OUTCOMES: ReadonlyArray<{ value: SailRunOutcome; label: string }> = [
  { value: "failed", label: "Failed" },
  { value: "succeeded", label: "Succeeded" },
  { value: "deferred", label: "Deferred" },
  { value: "skipped", label: "Skipped" },
  { value: "preview", label: "Dry run" },
  { value: "active", label: "Running" },
];

/** A calendar date as a date input holds it (YYYY-MM-DD) that is a real day. */
const DateOnly = z.string().refine((value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)));

/** The run history page's URL params. Anything that doesn't parse is dropped, so a stale link still opens the page. */
export const RunHistorySearch = z.object({
  /** A project id; none is every project. */
  project: z.string().min(1).optional().catch(undefined),
  /** None is all time. */
  range: z.enum(["24h", "7d", "30d", "custom"]).optional().catch(undefined),
  /** With `range=custom`: the first day, in the local time zone. */
  since: DateOnly.optional().catch(undefined),
  /** With `range=custom`: the last day, included. */
  until: DateOnly.optional().catch(undefined),
  /** None is any outcome. */
  outcome: SailRunOutcome.optional().catch(undefined),
  q: z.string().optional().catch(undefined),
});
export type RunHistorySearch = z.infer<typeof RunHistorySearch>;

/** Midnight at the start of a local calendar day, plus `days`, as an ISO instant. */
export function localDayStart(date: string, days = 0): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return new Date(year, month - 1, day + days).toISOString();
}

/**
 * The server's filter for a page's URL params. A custom range's days are local and both included, so `until` is the
 * start of the day after. Search text is trimmed, and nothing is sent for blank text.
 */
export function runHistoryFilter(automation: string, search: RunHistorySearch, now: Date): SailRunFilter {
  const filter: SailRunFilter = { automation };
  if (search.project) filter.projectId = search.project;
  if (search.range === "custom") {
    if (search.since) filter.since = localDayStart(search.since);
    if (search.until) filter.until = localDayStart(search.until, 1);
  } else if (search.range) {
    filter.since = new Date(now.getTime() - PRESET_MS[search.range]).toISOString();
  }
  if (search.outcome) filter.outcome = search.outcome;
  const q = search.q?.trim();
  if (q) filter.q = q;
  return filter;
}

/** The query string of a history request: the filter, and the cursor of the page after what is loaded. */
export function runHistoryParams(filter: SailRunFilter, cursor?: string): URLSearchParams {
  const params = new URLSearchParams({ automation: filter.automation });
  for (const key of ["projectId", "since", "until", "outcome", "q"] as const) {
    const value = filter[key];
    if (value) params.set(key, value);
  }
  if (cursor) params.set("cursor", cursor);
  return params;
}

/** The pages' runs in order, each once: a refetch may move a run to the page before. */
export function runsOfPages<T extends { id: string }>(pages: ReadonlyArray<{ runs: readonly T[] }> | undefined): T[] {
  const seen = new Set<string>();
  const runs: T[] = [];
  for (const run of pages?.flatMap((p) => p.runs) ?? []) {
    if (seen.has(run.id)) continue;
    seen.add(run.id);
    runs.push(run);
  }
  return runs;
}

/** Whether a filter narrows anything beyond the automation. */
export const isNarrowed = (search: RunHistorySearch): boolean =>
  !!search.project || !!search.range || !!search.outcome || !!search.q?.trim();

/** "Orchestrate runs in Alpha from 3 Mar to 5 Mar matching "x"": what a delete-all would act on, for its dialog. */
export function describeRunFilter(
  automationTitle: string | null,
  projectTitle: string | null,
  search: RunHistorySearch,
): string {
  const outcome = RUN_OUTCOMES.find((o) => o.value === search.outcome)?.label.toLowerCase();
  const parts = [
    automationTitle
      ? `${outcome ? `${outcome} ` : ""}${automationTitle} runs`
      : outcome
        ? `${outcome.charAt(0).toUpperCase()}${outcome.slice(1)} runs of every automation`
        : "Runs of every automation",
  ];
  if (projectTitle) parts.push(`in ${projectTitle}`);
  if (search.range === "custom") {
    if (search.since) parts.push(`from ${search.since}`);
    if (search.until) parts.push(`until ${search.until}`);
  } else if (search.range) {
    parts.push(`from the ${RUN_RANGES.find((r) => r.value === search.range)!.label.toLowerCase()}`);
  }
  const q = search.q?.trim();
  if (q) parts.push(`matching “${q}”`);
  return parts.join(" ");
}

/** What the delete dialog says about the runs it will leave: "2 on a task that isn't done…, 1 still queued…". */
export function keptText(result: Pick<DeleteSailRunsResult, "keptReasons">): string {
  return result.keptReasons.map(({ reason, count }) => `${count} ${KEPT_REASON_TEXT[reason]}`).join("; ");
}

/** The title of the delete dialog. */
export function deleteTitle(count: number): string {
  return count === 1 ? "Delete 1 run?" : `Delete ${count} runs?`;
}

/**
 * The agent session link a run's session was linked as on its task, so the run can open it as the task panel does;
 * null when the run has no task or session, or the link has since been removed.
 */
export function runSessionLink(
  tasks: ReadonlyArray<{ id: string; links: readonly TaskLink[] }> | undefined,
  run: Pick<SailRun, "taskId" | "sessionId">,
): Extract<TaskLink, { kind: "agent_session" }> | null {
  if (!run.taskId || !run.sessionId) return null;
  const links = tasks?.find((t) => t.id === run.taskId)?.links ?? [];
  for (const link of links) {
    if (link.kind === "agent_session" && link.ref.sessionId === run.sessionId) return link;
  }
  return null;
}

/** The first 8 characters of a session id, for a compact row; the whole id goes in its tooltip. */
export const shortSessionId = (sessionId: string): string => sessionId.slice(0, 8);

/** The Thread row's link text: a T3 Code deep link opens there; any other URL is just the thread. */
export const threadLinkLabel = (url: string): string =>
  url.startsWith("t3code://") ? "Open in T3 Code" : "Open thread";

/**
 * The history's Automation choices: every automation in the list's order, each followed by the parts of it (Task
 * sessions under Orchestrate, as "Orchestrate › Task sessions"), then the retired ones that still have runs.
 */
export function automationChoices(
  automations: ReadonlyArray<{ key: string; title: string }>,
  parts: readonly SailAutomationPart[],
): Array<{ value: string; label: string }> {
  const listed = new Set([...automations.map((a) => a.key), ...parts.map((p) => p.key)]);
  return [
    ...automations.flatMap((a) => [
      { value: a.key, label: a.title },
      ...parts.filter((p) => p.partOf === a.key).map((p) => ({ value: p.key, label: `${a.title} › ${p.title}` })),
    ]),
    // A part whose automation isn't listed (a test catalogue) still has its runs.
    ...parts.filter((p) => !automations.some((a) => a.key === p.partOf)).map((p) => ({ value: p.key, label: p.title })),
    // Retired ones still have runs worth finding, under their old names.
    ...Object.entries(RETIRED_AUTOMATION_TITLES)
      .filter(([key]) => !listed.has(key))
      .map(([key, label]) => ({ value: key, label: `${label} (retired)` })),
  ];
}

/**
 * The machine a run ran on, and how it got there: a connected machine's own Sail made it, or this server sent it there
 * (work without a task on a cloud board, ADR 0044). Null for a run made here.
 */
export function runMachineOf(run: Pick<SailRun, "machine" | "sentTo">): { name: string; how: string } | null {
  if (run.machine) return { name: run.machine.name, how: "by its own Sail" };
  if (run.sentTo) return { name: run.sentTo.name, how: "sent there by the board" };
  return null;
}
