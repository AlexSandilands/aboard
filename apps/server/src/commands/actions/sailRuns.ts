import { automationTitleOf, DEFERRAL_TEXT, SAIL_ALL_RUNS, taskLabel, type SailRun } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import { automationIn } from "../automationNames.ts";
import { ago, columns, commandWord, facts, lines, toType } from "../text.ts";
import { action, type CommandOn } from "../types.ts";

// What Sail did (docs/features/sail.md#run-history), and what its owner says to it.

const RUNS_SHOWN = 20;
/** As much of a run's id as a list shows, which tells it apart. */
const ID_SHOWN = 8;

const startingWith = ({ sail }: Services, start: string): SailRun[] =>
  sail
    .history({ automation: SAIL_ALL_RUNS, q: start, limit: 100 })
    .runs.filter((run) => run.id.toLowerCase().startsWith(start.toLowerCase()));

const hasRun = (services: Services, ref: string): boolean => startingWith(services, ref).length > 0;

function runNamed(services: Services, ref: string): SailRun {
  const [found, other] = startingWith(services, ref);
  if (other) throw new AppError("VALIDATION", `Several runs start with ${ref}. Give more of its id`);
  if (!found) throw new AppError("NOT_FOUND", `There is no run ${ref}. \`sail runs\` lists them`);
  return found;
}

/** How a run went, in a word or two. */
const outcomeOf = (run: SailRun): string =>
  run.dryRun
    ? "preview"
    : run.status === "skipped" && run.deferred
      ? `put off: ${DEFERRAL_TEXT[run.deferred]}`
      : run.status;

interface ShownRun {
  run: SailRun;
  automation: string;
  /** `#42 Its title`; null for work that belongs to no task, or a task that is gone. */
  task: string | null;
  project: string | null;
}

const orNull = <T>(read: () => T): T | null => {
  try {
    return read();
  } catch (error) {
    if (error instanceof AppError && error.code === "NOT_FOUND") return null;
    throw error;
  }
};

function shown(services: Services, run: SailRun): ShownRun {
  const task = run.taskId ? orNull(() => services.tasks.summary(run.taskId!)) : null;
  const projectId = run.projectId ?? task?.projectId;
  return {
    run,
    automation: automationTitleOf(services.sail.automations(), run.automation),
    task: task && `${taskLabel(task)} ${task.title}`,
    project: projectId ? (orNull(() => services.projects.get(projectId))?.title ?? null) : null,
  };
}

const flagged = (run: SailRun): boolean => run.needsAttention && !run.dismissedAt;

const rowOf = ({ run, automation, task, project }: ShownRun): string[] => [
  run.id.slice(0, ID_SHOWN),
  ago(run.createdAt),
  `${outcomeOf(run)}${flagged(run) ? " (!)" : ""}`,
  automation,
  task ?? project ?? "",
  run.summary.split("\n")[0]!.slice(0, 120),
];

const apart = (label: string, text: string | null): string | false => Boolean(text) && `\n--- ${label} ---\n${text}`;

function runText({ run, automation, task, project }: ShownRun, on: CommandOn): string {
  const machine = run.machine ?? run.sentTo;
  return lines(
    `${automation}: ${run.summary}`,
    facts([
      ["Run", run.id],
      ["Ended", run.finishedAt ? `${outcomeOf(run)}, ${ago(run.finishedAt)}` : null],
      ["State", run.finishedAt ? null : outcomeOf(run)],
      ["Task", task],
      ["Project", project],
      ["Machine", machine?.name],
      ["Ran", run.runner],
      ["Model", run.model && [run.model.provider, run.model.model, run.model.effort].filter(Boolean).join(" ")],
      ["Cost", run.costUsd !== null && `$${run.costUsd.toFixed(2)}`],
      ["Exit code", run.exitCode !== null && String(run.exitCode)],
      ["Thread", run.threadUrl],
      ["Dismissed", run.dismissedAt && ago(run.dismissedAt)],
    ]),
    flagged(run) &&
      `It needs attention. ${toType(on, `sail dismiss ${run.id.slice(0, ID_SHOWN)}`)} once it is dealt with.`,
    apart("error", run.error),
    apart("output", run.detail),
  );
}

export const sailRunActions = [
  action("sail runs", {
    isOn: ({ run }, services) => run !== undefined && hasRun(services, run),
    run: ({ run, task, projectId, automation, outcome, search, limit = RUNS_SHOWN, after }, { services }) => {
      if (run !== undefined) {
        if (task ?? projectId ?? automation ?? outcome ?? search ?? after) {
          throw new AppError("VALIDATION", "Name a run, or say which ones to list, not both");
        }
        return { runs: [shown(services, runNamed(services, run))], one: true, next: null };
      }
      // The number the page searches for is a task's own, so its runs are found by it.
      const summary = task === undefined ? null : services.tasks.summary(services.tasks.resolveId(task));
      if (summary && search !== undefined) {
        throw new AppError("VALIDATION", "Search all runs, or list a task's, not both");
      }
      const page = services.sail.history({
        automation:
          automation === undefined ? SAIL_ALL_RUNS : automationIn(services.sail.automations(), automation).key,
        projectId,
        outcome,
        q: summary ? taskLabel(summary) : search,
        cursor: after,
        limit,
      });
      return {
        runs: page.runs.filter((r) => !summary || r.taskId === summary.id).map((r) => shown(services, r)),
        one: false,
        next: page.nextCursor,
      };
    },
    text: ({ runs, one, next }, on) => {
      if (one) return runText(runs[0]!, on);
      if (runs.length === 0) return "Sail has no such runs.";
      return lines(
        columns(runs.map(rowOf)),
        next !== null && `\nThere are more. Add \`--after ${next}\` for the next ones.`,
      );
    },
  }),

  action("sail retry", {
    isOn: ({ run }, services) => hasRun(services, run),
    run: ({ run }, { services, actor }) => {
      const retried = services.sail.retry(runNamed(services, run).id, actor());
      return { run: retried, automation: shown(services, retried).automation, paused: services.sail.status().paused };
    },
    text: ({ automation, paused }, on) =>
      paused
        ? `${automation} will try again, but Sail is paused. ${commandWord(on, "sail resume")} lets it go on.`
        : `${automation} tries again on Sail's next pass, within a minute, if there is still something to do.`,
  }),

  action("sail dismiss", {
    isOn: ({ run }, services) => hasRun(services, run),
    run: ({ run }, { services, actor }) => {
      const dismissed = services.sail.dismiss(runNamed(services, run).id, actor());
      return { run: dismissed, automation: shown(services, dismissed).automation };
    },
    text: ({ automation }) => `Dismissed: that run of ${automation} no longer needs attention.`,
  }),
];
