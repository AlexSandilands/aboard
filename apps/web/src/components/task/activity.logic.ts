import { storedTaskNumber, TASK_STATUSES, autopilotRunEventText, type TaskEvent } from "@repo/contracts";

export type ActivityIcon =
  | "created"
  | "status"
  | "edit"
  | "note"
  | "plan"
  | "step_done"
  | "step_started"
  | "step_blocked"
  | "step"
  | "link"
  | "archive"
  | "project"
  | "delete"
  | "review"
  | "review_clean"
  | "review_findings"
  | "other";

export interface ActivityLine {
  icon: ActivityIcon;
  /** Sentence after the actor, e.g. "moved to In Progress". */
  text: string;
  /** Markdown body shown under the line (notes). */
  quote: string | null;
}

export interface ActivityContext {
  /** "1.2"-style label + current title per step id, for steps that still exist. */
  steps: ReadonlyMap<string, { label: string; title: string }>;
  projectTitle: (projectId: string) => string | undefined;
}

const STATUS_LABEL = new Map<string, string>(TASK_STATUSES.map((s) => [s.value, s.label]));
const FIELD_LABEL: Record<string, string> = {
  title: "title",
  description: "description",
  planContext: "plan context",
  autoReview: "auto-review setting",
  reviewModel: "reviewer model",
  operationModels: "Autopilot models",
  prReviewers: "PR reviewers",
  autopilot: "Autopilot flag",
};
const FINDING_STATUS_LABEL: Record<string, string> = { fixed: "fixed", wont_fix: "won't fix" };
const LINK_KIND_LABEL: Record<string, string> = {
  pr: "a pull request",
  ticket: "a ticket",
  t3_thread: "a T3 Code thread",
  issue: "a GitHub issue",
  agent_session: "an agent session",
  url: "a link",
};

const str = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);

/** Why a machine gave a finished task back by itself (remote-machines.md#handing-a-finished-task-back). */
const HAND_BACK_TEXT: Record<string, string> = { done: "done", wont_do: "won't do", archived: "archived" };

/** ". Kept 1 worktree there with work not pushed: <path>", for the worktrees the machine didn't remove. */
function keptText(value: unknown): string {
  const kept = Array.isArray(value)
    ? value.filter((k): k is { path: string } => typeof (k as { path?: unknown } | null)?.path === "string")
    : [];
  if (kept.length === 0) return "";
  const what = kept.length === 1 ? "1 worktree" : `${kept.length} worktrees`;
  return `. Kept ${what} there with work not pushed: ${kept.map((k) => k.path).join(", ")}`;
}
const INTENT_NOUN: Record<string, string> = {
  archive: "archive",
  delete: "delete",
  move_project: "move",
  archive_project: "project archive",
  delete_project: "project delete",
};

/**
 * "archive this", "delete this", "move this to project Web", "delete project Web": what an action waiting for a
 * machine does.
 */
function intentText(p: Record<string, unknown>, ctx: ActivityContext): string {
  const action = str(p.action);
  if (action === "move_project") {
    const title = ctx.projectTitle(str(p.to) ?? "");
    return title ? `move this to project ${title}` : "move this to another project";
  }
  if (action === "archive_project" || action === "delete_project") {
    const title = ctx.projectTitle(str(p.project) ?? "");
    const verb = action === "delete_project" ? "delete" : "archive";
    return title ? `${verb} project ${title}` : `${verb} its project`;
  }
  return action === "delete" ? "delete this" : "archive this";
}

const num = (value: unknown): number | null => (typeof value === "number" ? value : null);
/** Another task's number as an entry stored it: `42`, or `E7` for one a machine numbered. */
const taskNum = storedTaskNumber;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Human sentence for one task event. Unknown types fall back to their name. */
export function describeEvent(event: TaskEvent, ctx: ActivityContext): ActivityLine {
  const p = event.payload;
  const line = (icon: ActivityIcon, text: string, quote: string | null = null): ActivityLine => ({ icon, text, quote });
  const stepName = () => {
    const id = str(p.stepId);
    const known = id ? ctx.steps.get(id) : undefined;
    if (known) return `${known.label} ${known.title}`;
    return str(p.title) ?? "a step";
  };

  switch (event.type) {
    case "created": {
      const status = STATUS_LABEL.get(str(p.status) ?? "");
      const from = str(p.template) ? ` from the ${str(p.template)} template` : "";
      return line("created", status ? `created this in ${status}${from}` : `created this${from}`);
    }
    case "became_epic":
      return line("created", "turned this into an epic, since the imported issue is one");
    case "status_changed": {
      const to = `moved to ${STATUS_LABEL.get(str(p.to) ?? "") ?? str(p.to) ?? "?"}`;
      const merged = str(p.mergedPr);
      if (merged) return line("status", `${to} when ${merged} merged`);
      if (p.markedMerged === true) return line("status", `${to} once its branch was marked merged into main`);
      if (!str(p.clearedResolution)) return line("status", to);
      // An epic reopened by hand can stay where it was: its tasks may still add up to Done.
      const reopened = p.fromChildren === true ? "reopened as one of its tasks is open again" : "reopened this";
      return line("status", str(p.from) === str(p.to) ? reopened : `${reopened} and ${to}`);
    }
    case "closed": {
      const by = taskNum(p.byTask);
      const text =
        str(p.resolution) === "wont_do"
          ? "closed this as won't do"
          : str(p.resolution) === "duplicate"
            ? `closed this as a duplicate${by !== null ? ` of #${by}` : ""}`
            : `closed this as done${by !== null ? ` by #${by}` : " elsewhere"}`;
      const epic = taskNum(p.withEpic);
      const branch = str(p.abandonedBranch);
      return line(
        "status",
        text +
          (epic !== null ? ` with its epic #${epic}` : "") +
          (branch ? `, leaving its branch ${branch} unmerged` : ""),
      );
    }
    case "resolver_deleted": {
      const by = taskNum(p.number);
      return line("delete", `deleted ${by !== null ? `#${by}` : "the task"}, which closed this`);
    }
    case "updated": {
      const fields = Array.isArray(p.fields) ? p.fields.filter((f): f is string => typeof f === "string") : [];
      const names = fields.map((f) => FIELD_LABEL[f] ?? f);
      return line("edit", names.length ? `edited the ${names.join(", ")}` : "edited the task");
    }
    case "labels_changed": {
      const list = (value: unknown) =>
        Array.isArray(value) ? value.filter((l): l is string => typeof l === "string") : [];
      const added = list(p.added);
      const removed = list(p.removed);
      const parts = [
        added.length ? `added ${plural(added.length, "label")} ${added.join(", ")}` : null,
        removed.length ? `removed ${removed.join(", ")}` : null,
      ].filter(Boolean);
      return line("edit", parts.length ? parts.join("; ") : "changed the labels");
    }
    case "delivery_changed":
      return line(
        "edit",
        str(p.delivery) === "integration"
          ? `set delivery to the integration branch${str(p.branch) ? ` ${str(p.branch)}` : ""}`
          : "set delivery to pull requests to main",
      );
    case "integration_marked_merged":
      return line("edit", `marked ${str(p.branch) ?? "its integration branch"} as merged into the default branch`);
    case "suggested_model_changed": {
      const tier = str(p.tier);
      return line("edit", tier ? `suggested the ${tier} model tier` : "cleared the suggested model", str(p.reason));
    }
    case "moved_project": {
      const title = ctx.projectTitle(str(p.to) ?? "");
      return line("project", title ? `moved to project ${title}` : "moved to another project");
    }
    case "restored": {
      const from = taskNum(p.backupNumber);
      return line(
        "created",
        from !== null ? `restored this from a backup (as #${from})` : "restored this from a backup",
      );
    }
    case "imported": {
      const from = str(p.from) ?? "another machine";
      const number = num(p.fromNumber);
      const dropped = num(p.droppedLinks);
      return line(
        "created",
        `${p.mode === "copy" ? "copied" : "moved"} this from ${from}${number !== null ? ` (#${number} there)` : ""}`,
        dropped ? `${plural(dropped, "T3 thread or agent session link")} stayed on ${from}.` : null,
      );
    }
    case "moved_away": {
      const machine = str(p.machine) ?? "another machine";
      const number = num(p.number);
      const notes = [
        p.changedSince ? "It changed here after the backup it was moved from; those changes didn't go with it." : null,
        p.busy ? "Work was still going on it here." : null,
        str(p.alsoMovedTo) ? `It had also been moved to ${str(p.alsoMovedTo)}, so it is open on both.` : null,
      ].filter(Boolean);
      return line(
        "archive",
        `moved this to ${machine}${number !== null ? ` as #${number}` : ""} and archived it here`,
        notes.length ? notes.join(" ") : null,
      );
    }
    case "archived":
    case "unarchived": {
      const withEpic = num(p.withEpic);
      const becauseTask = taskNum(p.becauseTask);
      if (becauseTask !== null) {
        return line("archive", `unarchived this because #${becauseTask} was ${p.reopened ? "reopened" : "unarchived"}`);
      }
      return line("archive", `${event.type} this${withEpic !== null ? ` with epic #${withEpic}` : ""}`);
    }
    case "note":
      return line("note", "left a note", str(p.text));
    case "attention_requested":
      return line("note", "asked for your attention", str(p.message));
    case "attention_cleared":
      return line("other", "cleared the request for attention");
    case "attention_dismissed":
    case "attention_restored": {
      const flags = Array.isArray(p.flags) ? p.flags.filter((f): f is string => typeof f === "string") : [];
      const what = flags.length === 1 ? "a flag" : plural(flags.length, "flag");
      return line(
        "other",
        event.type === "attention_dismissed" ? `dismissed ${what}` : `restored ${what}`,
        flags.join("\n") || undefined,
      );
    }
    case "plan_set": {
      const steps = num(p.steps);
      const phases = num(p.phases);
      const deleted = Array.isArray(p.deleted) ? p.deleted.filter((d): d is string => typeof d === "string") : [];
      return line(
        "plan",
        steps !== null && phases !== null
          ? `set the plan (${plural(phases, "phase")}, ${plural(steps, "step")})`
          : "set the plan",
        deleted.length
          ? `Deleted ${plural(deleted.length, "step")}:\n\n${deleted.map((d) => `- ${d}`).join("\n")}`
          : null,
      );
    }
    case "phase_added":
      return line("plan", `added phase ${str(p.title) ?? ""}`.trim());
    case "phase_updated":
      return line("plan", `renamed a phase to ${str(p.title) ?? "?"}`);
    case "phase_deleted":
      return line("delete", `deleted phase ${str(p.title) ?? ""}`.trim());
    case "steps_added": {
      const count = num(p.count) ?? 1;
      return line("plan", `added ${plural(count, "step")}`);
    }
    case "step_updated": {
      const to = str(p.to);
      if (to === "done") return line("step_done", `completed ${stepName()}`);
      if (to === "in_progress") return line("step_started", `started ${stepName()}`);
      if (to === "blocked") return line("step_blocked", `marked ${stepName()} blocked`);
      if (to === "skipped") return line("step", `skipped ${stepName()}`);
      if (to === "todo") return line("step", `reopened ${stepName()}`);
      return line("edit", `edited ${stepName()}`);
    }
    case "step_moved":
      return line("step", `moved ${stepName()}`);
    case "step_deleted":
      return line("delete", `deleted step ${str(p.title) ?? ""}`.trim());
    case "link_added":
      return line("link", `linked ${LINK_KIND_LABEL[str(p.kind) ?? ""] ?? "a link"}`);
    case "link_removed":
      return line("link", `removed ${LINK_KIND_LABEL[str(p.kind) ?? ""] ?? "a link"}`);
    case "blocker_added":
    case "blocker_removed":
    case "blocks_added":
    case "blocks_removed":
    case "blocker_deleted":
    case "blocked_deleted": {
      const other = taskNum(p.task);
      const task = `${other !== null ? `#${other}` : "a task"}${str(p.title) ? ` ${str(p.title)}` : ""}`;
      const text = {
        blocker_added: `made this blocked by ${task}`,
        blocker_removed: `removed ${task} as a blocker`,
        blocks_added: `made this block ${task}`,
        blocks_removed: `stopped this blocking ${task}`,
        blocker_deleted: `deleted ${task}, which blocked this`,
        blocked_deleted: `deleted ${task}, which this blocked`,
      } as const;
      return line(event.type.endsWith("_deleted") ? "delete" : "link", text[event.type]);
    }
    case "review_opened": {
      const round = num(p.round);
      const why = str(p.trigger) === "move" ? " (moved to Review)" : "";
      return line("review", `opened review round ${round ?? "?"}${why}`);
    }
    case "review_submitted": {
      const counts = (typeof p.findings === "object" && p.findings !== null ? p.findings : {}) as Record<
        string,
        unknown
      >;
      const parts = Object.entries(counts).flatMap(([severity, n]) =>
        typeof n === "number" && n > 0 ? [`${n} ${severity}`] : [],
      );
      const round = num(p.round) ?? "?";
      return parts.length
        ? line("review_findings", `reviewed round ${round}: ${parts.join(", ")}`)
        : line("review_clean", `reviewed round ${round}: no findings`);
    }
    case "finding_resolved": {
      const label = str(p.finding) ?? "a finding";
      const status = str(p.status) ?? "";
      const text =
        status === "open" ? `reopened ${label}` : `marked ${label} ${FINDING_STATUS_LABEL[status] ?? status}`;
      return line(status === "fixed" ? "step_done" : "review", text, str(p.note));
    }
    case "review_status": {
      const round = num(p.round) ?? "?";
      const status = str(p.status);
      const text =
        status === "running"
          ? `started reviewing round ${round}`
          : status === "stalled"
            ? `found no reviewer for round ${round}`
            : status === "failed"
              ? `couldn't review round ${round}`
              : `reopened review round ${round}`;
      return line(status === "failed" || status === "stalled" ? "step_blocked" : "review", text, str(p.error));
    }
    case "autopilot_run":
      return line("other", autopilotRunEventText(p));
    case "run_on": {
      const machine = str(p.machine);
      if (!machine) return line("other", "set this to run where its project's tasks run");
      return line("other", machine === "here" ? "set this to run on this machine" : `set this to run on ${machine}`);
    }
    case "handed_over":
      return line("other", `handed this to ${str(p.machine) ?? "a machine"}, which orders its changes from here`);
    case "released": {
      const machine = str(p.machine) ?? "the machine";
      if (p.forced === true) return line("other", `took this back from ${machine} without waiting for it`);
      if (p.lost === true) return line("other", `took this back: ${machine} no longer has it`);
      if (p.moved === true) return line("other", "took this back from its machine: it moved to another board");
      const handedBack = str(p.handedBack);
      if (handedBack) {
        const why = HAND_BACK_TEXT[handedBack] ?? handedBack.replace(/_/g, " ");
        // The machine is the actor, so the line reads "engine handed this back: done".
        return line("other", `handed this back: ${why}${keptText(p.kept)}`);
      }
      return line("other", `took this back from ${machine}`);
    }
    // An archive, delete or move waiting for the machine holding the task (remote-machines.md#archiving-deleting-and-moving-a-held-task).
    case "intent_waiting": {
      const machine = str(p.machine) ?? "its machine";
      const tasks = Array.isArray(p.tasks) ? p.tasks.filter((t): t is string => typeof t === "string") : [];
      const once =
        tasks.length > 0 ? `once ${machine} gives ${tasks.join(", ")} back` : `once ${machine} gives it back`;
      return line("other", `asked to ${intentText(p, ctx)} ${once}`);
    }
    case "intent_cancelled":
      return line("other", `cancelled the ${INTENT_NOUN[str(p.action) ?? ""] ?? "action"} waiting for its machine`);
    case "intent_failed":
      return line("other", `couldn't ${intentText(p, ctx)} once it was back`, str(p.reason));
    case "edit_refused": {
      const reason = str(p.reason);
      return line("other", `took back a change made here: the machine refused it${reason ? ` (${reason})` : ""}`);
    }
    case "renumbered":
      return line("other", `gave this a new number: #${taskNum(p.from) ?? "?"} was taken`);
    default:
      return line("other", event.type.replace(/[_.]+/g, " "));
  }
}
