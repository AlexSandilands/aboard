import { taskLabel, FINDING_SEVERITIES, type FindingSeverity } from "@repo/contracts";
import type { LogbookTask, BoardLogbook, FinishedTask } from "../services/logbook.ts";
import { OPEN_STATUSES } from "../services/logbook.ts";
import { statusLabel } from "./format.ts";

/** How much of each section is shown; the rest is counted ("N more") and found with get_task. */
export const LOGBOOK_CAPS = {
  finished: 15,
  titles: 12,
  areas: 8,
  prReviews: 10,
  failures: 5,
  stalls: 10,
  notes: 8,
  spendTasks: 8,
  spendItems: 6,
} as const;

const NOTE_LENGTH = 200;
const REASON_LENGTH = 160;

const ref = (t: LogbookTask) => taskLabel(t);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const cut = (text: string, max: number) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 3)}...` : one;
};
const more = (shown: number, total: number, indent: string) =>
  total > shown ? [`${indent}(${total - shown} more)`] : [];

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

const stamp = (iso: string) => iso.slice(0, 16).replace("T", " ");

function finishedLine(t: FinishedTask): string {
  const spent = OPEN_STATUSES.flatMap((s) => {
    const ms = t.inStatus[s];
    return ms === undefined ? [] : [`${statusLabel(s)} ${duration(ms)}`];
  });
  const extras = [
    t.resolution ? `closed as ${t.resolution}` : null,
    spent.length ? spent.join(", ") : null,
    t.localRounds ? plural(t.localRounds, "local review round") : null,
    t.prRounds ? plural(t.prRounds, "PR review round") : null,
    t.stepsBlocked ? `${plural(t.stepsBlocked, "step")} blocked` : null,
    t.stepsSkipped ? `${plural(t.stepsSkipped, "step")} skipped` : null,
  ].filter((part) => part !== null);
  return `  ${ref(t)} ${t.title} — ${stamp(t.finishedAt)}${extras.length ? ` · ${extras.join(" · ")}` : ""}`;
}

/** The directory a file is in, so findings group by area rather than one line each. */
const areaOf = (file: string | null): string => {
  if (!file) return "(no file)";
  const slash = file.replace(/\\/g, "/").lastIndexOf("/");
  return slash < 0 ? "(repo root)" : file.replace(/\\/g, "/").slice(0, slash);
};

function tally<T>(items: readonly T[], key: (item: T) => string): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function findingLines(logbook: BoardLogbook): string[] {
  const { rounds, local, pr } = logbook.reviews;
  const lines: string[] = [];
  if (rounds.total === 0 && local.length === 0 && pr.length === 0) return ["  none"];

  if (rounds.total > 0) {
    const trouble = [
      rounds.failed ? `${rounds.failed} failed` : null,
      rounds.stalled ? `${rounds.stalled} stalled` : null,
    ].filter((part) => part !== null);
    lines.push(`  Local review: ${plural(rounds.total, "round")}${trouble.length ? ` (${trouble.join(", ")})` : ""}`);
  }
  if (local.length > 0) {
    const bySeverity = FINDING_SEVERITIES.map((s) => [s, local.filter((f) => f.severity === s).length] as const)
      .filter(([, n]) => n > 0)
      .map(([s, n]) => `${n} ${s}`);
    const byStatus = (["open", "fixed", "wont_fix"] as const)
      .map((s) => [s, local.filter((f) => f.status === s).length] as const)
      .filter(([, n]) => n > 0)
      .map(([s, n]) => `${n} ${s === "wont_fix" ? "won't fix" : s}`);
    lines.push(`  ${plural(local.length, "finding")}: ${bySeverity.join(", ")} (${byStatus.join(", ")})`);
    const areas = tally(local, (f) => areaOf(f.file));
    lines.push(
      `  By area: ${areas
        .slice(0, LOGBOOK_CAPS.areas)
        .map(([area, n]) => `${area} (${n})`)
        .join(", ")}${areas.length > LOGBOOK_CAPS.areas ? `, ${areas.length - LOGBOOK_CAPS.areas} more` : ""}`,
    );
    // The most severe first, so the cap drops nits and not blockers.
    const order = (s: FindingSeverity) => FINDING_SEVERITIES.indexOf(s);
    const ranked = [...local].sort((a, b) => order(a.severity) - order(b.severity));
    for (const f of ranked.slice(0, LOGBOOK_CAPS.titles)) {
      lines.push(`    ${f.severity} ${ref(f)} ${f.label}${f.file ? ` ${f.file}` : ""}: ${cut(f.title, REASON_LENGTH)}`);
    }
    lines.push(...more(LOGBOOK_CAPS.titles, local.length, "    "));
  }
  if (pr.length > 0) {
    lines.push(`  Sail PR reviews: ${pr.length}`);
    for (const r of pr.slice(0, LOGBOOK_CAPS.prReviews)) {
      const found = FINDING_SEVERITIES.map((s) => [s, r.counts[s]] as const)
        .filter(([, n]) => n > 0)
        .map(([s, n]) => `${n} ${s}`);
      const fyi = r.fyi > 0 ? `${r.fyi} FYI` : null;
      const what = [...found, fyi].filter((part) => part !== null).join(", ") || "no issues";
      const outcome = r.handoff === "gave_up" ? "gave up" : r.handoff;
      lines.push(`    ${ref(r)} round ${r.round}/${r.maxRounds}: ${what} (${outcome})`);
    }
    lines.push(...more(LOGBOOK_CAPS.prReviews, pr.length, "    "));
  }
  return lines;
}

function runLines(logbook: BoardLogbook): string[] {
  if (logbook.runs.length === 0) return ["  none"];
  const lines: string[] = [];
  for (const group of logbook.runs) {
    const counts = [
      `${group.succeeded} succeeded`,
      group.failed ? `${group.failed} failed` : null,
      group.skipped ? `${group.skipped} skipped` : null,
      group.retries ? `${group.retries} ${group.retries === 1 ? "retry" : "retries"}` : null,
      group.gaveUp ? `${group.gaveUp} gave up` : null,
    ].filter((part) => part !== null);
    lines.push(`  ${group.title}: ${plural(group.total, "run")}: ${counts.join(", ")}`);
    for (const f of group.failures.slice(0, LOGBOOK_CAPS.failures)) {
      const task = f.task ? `${ref(f.task)} ` : "";
      lines.push(`    failed ${task}${f.restarted ? "(board restarted) " : ""}— ${cut(f.reason, REASON_LENGTH)}`);
    }
    lines.push(...more(LOGBOOK_CAPS.failures, group.failures.length, "    "));
  }
  return lines;
}

const HARNESS_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "copilot-cli": "Copilot CLI",
  t3_thread: "T3 Code threads",
};

const usd = (n: number) => (n > 0 && n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);

function compactTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}

function spendLines(logbook: BoardLogbook): string[] {
  const s = logbook.spend;
  if (s.tokens === 0 && s.sailReportedUsd === 0) return ["  none recorded"];
  const lines = [
    `  ~${usd(s.costUsd)} API-equivalent · ${compactTokens(s.tokens)} tokens${
      s.unpricedTokens > 0 ? ` (${compactTokens(s.unpricedTokens)} on models with no price, not in the cost)` : ""
    }`,
  ];
  const list = (label: string, items: Array<{ key: string; costUsd: number }>, name = (k: string) => k) => {
    if (items.length === 0) return;
    const shown = items.slice(0, LOGBOOK_CAPS.spendItems).map((i) => `${name(i.key)} ${usd(i.costUsd)}`);
    const hidden = items.length - shown.length;
    lines.push(`  ${label}: ${shown.join(", ")}${hidden > 0 ? `, ${hidden} more` : ""}`);
  };
  list("By model", s.models);
  list("By harness", s.harnesses, (k) => HARNESS_NAMES[k] ?? k);
  list("Board runs by automation", s.automations);
  if (s.sailReportedUsd > 0) lines.push(`  Sail runs reported ${usd(s.sailReportedUsd)} themselves`);
  if (s.tasks.length > 0) {
    lines.push("  Top tasks:");
    for (const t of s.tasks.slice(0, LOGBOOK_CAPS.spendTasks))
      lines.push(`    ${ref(t)} ${t.title} — ${usd(t.costUsd)}`);
    lines.push(...more(LOGBOOK_CAPS.spendTasks, s.tasks.length, "    "));
  }
  return lines;
}

/** The text board_logbook returns: one section per question, each cut to its cap. */
/** `showTask`: what shows one of its tasks, to whoever reads this. */
export function renderLogbook(logbook: BoardLogbook, showTask = "get_task"): string {
  const scope = logbook.project ? logbook.project.title : "all projects";
  const lines = [`Board Logbook ${stamp(logbook.from)} to ${stamp(logbook.to)} UTC  ·  ${scope}`];

  lines.push("", `Tasks finished (${logbook.finished.length}):`);
  if (logbook.finished.length === 0) lines.push("  none");
  for (const t of logbook.finished.slice(0, LOGBOOK_CAPS.finished)) lines.push(finishedLine(t));
  lines.push(...more(LOGBOOK_CAPS.finished, logbook.finished.length, "  "));

  lines.push("", "Review findings:", ...findingLines(logbook));
  lines.push("", "Sail runs:", ...runLines(logbook));

  lines.push("", `Stalls (${logbook.stalls.length}):`);
  if (logbook.stalls.length === 0) lines.push("  none");
  for (const s of logbook.stalls.slice(0, LOGBOOK_CAPS.stalls)) {
    lines.push(
      `  ${ref(s)} ${s.title} — ${stamp(s.at)} ${s.kind === "stale" ? "stale" : "waiting for input"}: ${cut(s.text, REASON_LENGTH)}`,
    );
  }
  lines.push(...more(LOGBOOK_CAPS.stalls, logbook.stalls.length, "  "));

  lines.push("", `Latest note per task (${logbook.notes.length}, newest first):`);
  if (logbook.notes.length === 0) lines.push("  none");
  for (const n of logbook.notes.slice(0, LOGBOOK_CAPS.notes)) {
    lines.push(`  ${ref(n)} ${stamp(n.at)} ${n.actor}: ${cut(n.text, NOTE_LENGTH)}`);
  }
  lines.push(...more(LOGBOOK_CAPS.notes, logbook.notes.length, "  "));

  lines.push(
    "",
    "Spend (estimates at API list prices; a session shared by tasks counts once):",
    ...spendLines(logbook),
  );

  lines.push("", `Drill into a task with ${showTask}.`);
  return lines.join("\n");
}
