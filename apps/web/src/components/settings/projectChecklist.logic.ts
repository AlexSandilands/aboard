import {
  ProjectCheckFields,
  verifyCommandLine,
  verifyDuration,
  verifyFilePath,
  verifyFileText,
  type CheckExpect,
  type MachineProjectChecks,
  type MachineProjectView,
  type ProjectCheck,
  type ProjectCheckRow,
  type ProjectChecklist,
  type ProjectChecklistView,
  type ReadinessRow,
  type SetProjectChecklistInput,
} from "@repo/contracts";

// A project's checklist (docs/features/fleet.md#a-projects-checklist): the editor on the project's settings
// page and what the machine card shows of it.

/** A check as the edit form holds it: text fields, read back with readForm. */
export interface CheckForm {
  label: string;
  program: string;
  /** The arguments separated by spaces; none can hold a space. */
  args: string;
  exitCode: string;
  minVersion: string;
  stdoutMatches: string;
  fix: string;
}

export const EMPTY_FORM: CheckForm = {
  label: "",
  program: "",
  args: "--version",
  exitCode: "0",
  minVersion: "",
  stdoutMatches: "",
  fix: "",
};

export const formOf = (check: ProjectCheckFields): CheckForm => ({
  label: check.label,
  program: check.program,
  args: check.args.join(" "),
  exitCode: String(check.expect.exitCode),
  minVersion: check.expect.minVersion ?? "",
  stdoutMatches: check.expect.stdoutMatches ?? "",
  fix: check.fix ?? "",
});

const FIELD_NAMES: Record<string, string> = {
  label: "Name",
  program: "Program",
  args: "Arguments",
  exitCode: "Exit code",
  minVersion: "Lowest version",
  stdoutMatches: "Output must match",
  fix: "How to fix it",
};

/** The form as a check, or the first thing wrong with it in a sentence. */
export function readForm(form: CheckForm): { fields: ProjectCheckFields } | { error: string } {
  const exit = form.exitCode.trim() === "" ? 0 : Number(form.exitCode.trim());
  const parsed = ProjectCheckFields.safeParse({
    label: form.label,
    program: form.program.trim(),
    args: form.args.split(/\s+/).filter(Boolean),
    expect: {
      exitCode: exit,
      minVersion: form.minVersion.trim() || null,
      stdoutMatches: form.stdoutMatches.trim() || null,
    },
    fix: form.fix.trim() || null,
  });
  if (parsed.success) return { fields: parsed.data };
  const issue = parsed.error.issues[0]!;
  const key = issue.path.findLast((p): p is string => typeof p === "string") ?? "";
  const name = FIELD_NAMES[key] ?? "The check";
  const why =
    issue.code === "too_small" ? "can't be empty" : issue.code === "invalid_type" ? "isn't a number" : issue.message;
  return { error: `${name} ${why}.` };
}

/** What the run must show, in words: "exits 0 and prints 11 or later". */
export function expectWords(expect: CheckExpect): string {
  const parts = [`exits ${expect.exitCode}`];
  if (expect.minVersion) parts.push(`prints ${expect.minVersion} or later`);
  if (expect.stdoutMatches) parts.push(`prints a match for /${expect.stdoutMatches}/`);
  return parts.join(" and ");
}

/** A change to the list before it is saved: drop, add or edit checks. */
export type CheckChange = (checks: ProjectCheck[]) => Array<ProjectCheckFields & { id?: string; accepted: boolean }>;

/** The whole list as the save route takes it, after `change` (which may drop, add or edit checks). */
export function checklistInput(
  checklist: ProjectChecklist | null,
  change: CheckChange = (c) => c,
  enabled = checklist?.enabled ?? true,
): SetProjectChecklistInput {
  return {
    enabled,
    checks: change(checklist?.checks ?? []).map((c) => ({
      ...(c.id ? { id: c.id } : {}),
      label: c.label,
      program: c.program,
      args: c.args,
      expect: c.expect,
      fix: c.fix,
      accepted: c.accepted,
    })),
  };
}

/** Each machine's state of one check, for the chips on its row. */
export function machineStates(
  view: ProjectChecklistView,
  checkId: string,
): Array<{ machineId: string; name: string; row: ProjectCheckRow | null }> {
  return view.machines.map((m) => ({
    machineId: m.machineId,
    name: m.name,
    row: m.checks.rows.find((r) => r.id === checkId) ?? null,
  }));
}

const bad = (row: ProjectCheckRow) => row.state === "missing" || row.state === "failing";

/** A project's checks on a machine in a badge: how many pass, or why that isn't known. */
export function checksBadge(checks: MachineProjectChecks): {
  tone: "success" | "warning" | "outline" | "error";
  label: string;
} {
  const total = checks.rows.length;
  const failing = checks.rows.filter(bad).length;
  const known = checks.rows.filter((r) => r.state !== "unknown").length;
  if (checks.error && !checks.checkedAt) return { tone: "error", label: "Checks couldn't run" };
  if (failing > 0) return { tone: "warning", label: `${total - failing} of ${total} checks pass` };
  if (known === 0) return { tone: "outline", label: checks.running ? "Checking…" : "Checks not run yet" };
  if (known < total) return { tone: "outline", label: `${known} of ${total} checked` };
  return { tone: "success", label: total === 1 ? "1 check passes" : `${total} checks pass` };
}

const ROW_WORDS: Record<ProjectCheckRow["state"], string> = {
  ok: "Passes",
  missing: "Missing",
  failing: "Failing",
  unknown: "Not checked",
};

/**
 * The checks of every project set up on the machine that need the user, as rows of the card's Needs you list: named
 * with their project, each with its fix to run there.
 */
export function projectNeeds(projects: readonly MachineProjectView[]): ReadinessRow[] {
  return projects.flatMap((project) =>
    (project.checks?.rows ?? []).filter(bad).map((row): ReadinessRow => ({
      id: `project:${project.projectId}:${row.id}`,
      group: "cli",
      name: row.label,
      state: row.state,
      words: `${ROW_WORDS[row.state]} · ${project.title}`,
      detail: row.detail,
      fix: row.fix ? { command: row.fix, where: "machine" } : null,
      // Copy-only: the board has no fix of its own to run for a project's check.
      fixId: null,
    })),
  );
}

export const rowWords = (row: ProjectCheckRow): string => ROW_WORDS[row.state];

/** Who proposed the checklist and when, in a line; null when no agent has. `ago` reads a time ("3 hours ago"). */
export function proposedLine(checklist: ProjectChecklist | null, ago: (iso: string) => string): string | null {
  if (!checklist?.generatedAt) return null;
  const on = checklist.proposedOn ? ` from ${checklist.proposedOn.name}'s checkout` : "";
  return `Proposed by an agent${on} ${ago(checklist.generatedAt)}.`;
}

/**
 * The repository's verify step as the section shows it, from what was read last: Review PRs' last base-merge check (at a
 * PR's merged head) or the last proposal (a machine's checkout). `found` says where that was; null when it isn't known.
 */
export type VerifyStepView =
  | { kind: "committed"; path: string; command: string; timeoutMinutes: number | null; found: string | null }
  | { kind: "invalid"; path: string; error: string; found: string | null }
  | { kind: "none"; path: string; found: string }
  | { kind: "suggested"; path: string; command: string; timeoutMinutes: number; why: string; file: string };

/** The newest base-merge check, when it is newer than the last proposal. */
const newerLastVerify = (checklist: ProjectChecklist | null) => {
  const last = checklist?.lastVerify ?? null;
  if (!last) return null;
  return !checklist?.generatedAt || Date.parse(last.at) >= Date.parse(checklist.generatedAt) ? last : null;
};

export function verifyStepView(checklist: ProjectChecklist | null): VerifyStepView | null {
  const last = newerLastVerify(checklist);
  if (last) {
    const found = `at PR #${last.pr}'s merged head on ${last.machine.name} (${last.branch})`;
    const { run } = last;
    if (run.declared) {
      return run.command
        ? {
            kind: "committed",
            path: verifyFilePath(),
            command: verifyCommandLine(run.command),
            timeoutMinutes: null,
            found,
          }
        : { kind: "invalid", path: verifyFilePath(), error: run.tail || "It isn't a verify step.", found };
    }
    if (!checklist?.suggestedVerify) return { kind: "none", path: verifyFilePath(), found };
  }
  const found = checklist?.verifyFile;
  const where = checklist?.proposedOn ? `in ${checklist.proposedOn.name}'s checkout` : null;
  if (found && !last) {
    return found.step
      ? {
          kind: "committed",
          path: found.path,
          command: verifyCommandLine(found.step.command),
          timeoutMinutes: found.step.timeoutMinutes,
          found: where,
        }
      : { kind: "invalid", path: found.path, error: found.error ?? "It isn't a verify step.", found: where };
  }
  const suggested = checklist?.suggestedVerify;
  if (!suggested) return null;
  return {
    kind: "suggested",
    path: verifyFilePath(),
    command: verifyCommandLine(suggested.command),
    timeoutMinutes: suggested.timeoutMinutes,
    why: suggested.why,
    file: verifyFileText(suggested),
  };
}

/** The verify step's last run on a merged branch, in a line, with the end of its output when it failed. */
export interface VerifyRunView {
  ok: boolean;
  line: string;
  tail: string | null;
}

/** Null when Review PRs never ran one: no base merge was checked, or the repository declared none there. */
export function lastVerifyView(checklist: ProjectChecklist | null, ago: (iso: string) => string): VerifyRunView | null {
  const last = checklist?.lastVerify;
  if (!last?.run.declared) return null;
  const run = last.run;
  const took = verifyDuration(run.durationMs);
  const how = run.ok
    ? `passed in ${took}`
    : run.command === null
      ? "failed: the file isn't a verify step"
      : run.timedOut
        ? `timed out after ${took}`
        : run.exitCode === null
          ? "couldn't be run"
          : `failed (exit ${run.exitCode}) after ${took}`;
  return {
    ok: run.ok,
    line: `Last run on a merged branch: ${how}, on ${last.machine.name} for PR #${last.pr} (${last.branch}), ${ago(last.at)}.`,
    tail: run.ok || run.command === null ? null : run.tail.trim() || null,
  };
}
