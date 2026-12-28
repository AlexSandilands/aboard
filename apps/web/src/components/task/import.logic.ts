import {
  parseGithubMilestone,
  parseImportSource,
  ticketLabel,
  type TaskImport,
  type TaskKind,
  type TicketSystem,
} from "@repo/contracts";

/** Where a task's import reads from: "<System> PROJ-1" or "GitHub acme/app#45" or "GitHub acme/app milestone 7". */
export function importSourceLabel(sourceUrl: string, ticketSystems: readonly TicketSystem[] = []): string {
  const source = parseImportSource(sourceUrl, ticketSystems);
  if (source?.kind === "ticket") return ticketLabel(ticketSystems, source.ref);
  if (source?.kind === "issue" || source?.kind === "milestone") return `GitHub ${source.placeholder}`;
  return sourceUrl;
}

/** Whether an import reads a GitHub milestone, which becomes an epic of its open issues. */
function isMilestoneImport(sourceUrl: string): boolean {
  return parseGithubMilestone(sourceUrl) !== null;
}

/**
 * What the card and panel say while an import runs: the machine whose agent reads it, or that it waits for one. Null
 * once it has finished or failed.
 */
export function importPendingLabel(task: { import: TaskImport | null }): string | null {
  const pending = task.import;
  if (pending?.status !== "pending") return null;
  if (pending.waiting) return "Waiting for a machine";
  return pending.machine ? `Importing on ${pending.machine}` : "Fetching details…";
}

/**
 * An imported epic's tasks while some of them are still importing: how many have finished (or failed) of those created
 * from an issue. Null for anything else, and once they all have.
 */
function epicImportProgress(task: {
  kind: TaskKind;
  import: TaskImport | null;
  children: ReadonlyArray<{ import: TaskImport | null }>;
}): { done: number; total: number } | null {
  if (task.kind !== "epic" || !task.import) return null;
  const imported = task.children.filter((c) => c.import !== null);
  const done = imported.filter((c) => c.import!.status !== "pending").length;
  return done < imported.length ? { done, total: imported.length } : null;
}

export interface ImportNotice {
  state: "pending" | "failed" | "epic";
  title: string;
  text: string;
}

/** What the task's page says of its import: it runs, it failed and why, or how far an epic's tasks have got. */
export function importNotice(
  task: Parameters<typeof epicImportProgress>[0],
  ticketSystems: readonly TicketSystem[] = [],
): ImportNotice | null {
  if (!task.import) return null;
  const { sourceUrl, status, error, waiting } = task.import;
  const source = importSourceLabel(sourceUrl, ticketSystems);
  const milestone = isMilestoneImport(sourceUrl);
  if (status === "failed") {
    const reason = (error ?? "The import failed.").replace(/([^.!?])$/, "$1.");
    return { state: "failed", title: `Couldn't import ${source}`, text: `${reason} The task is usable as it is.` };
  }
  const pending = importPendingLabel(task);
  if (pending) {
    return {
      state: "pending",
      title: pending,
      text: waiting
        ? `${waiting} It starts as soon as one can read ${source}.`
        : milestone
          ? `Reading ${source} to make it an epic of its open issues.`
          : `Reading ${source} to fill in the title, description and labels.`,
    };
  }
  const progress = epicImportProgress(task);
  if (!progress) return null;
  return {
    state: "epic",
    title: `Importing the epic's tasks: ${progress.done} of ${progress.total}`,
    text: `${source} ${milestone ? "became an epic of its open issues" : "is an epic"}. Each of its tasks fills in its details as its issue is read.`,
  };
}
