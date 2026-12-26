import {
  overrideValue,
  SAIL_MERGE_EPIC_PRS,
  type ModelChoice,
  type NotMerging,
  type TaskDetail,
  type TaskOperationId,
} from "@repo/contracts";
import { useId, type ReactNode } from "react";

import { TriangleAlertIcon } from "lucide-react";
import { inheritDetail, resolvesTo } from "~/components/models/choicePicker.logic";
import { ModelChoicePicker } from "~/components/models/ModelChoicePicker";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { useEditPrReviewers, useUpdateTask } from "~/state/mutations";
import { useBoard, useSettings } from "~/state/queries";
import { cn } from "~/lib/utils";
import { automationUpdate, MAY_FLAGS, mayState, type AutomationChange } from "./automation.logic";
import { PrReviewersControl } from "./PrReviewersControl";
import { TaskOperationPicker } from "./TaskOperationPicker";

/** Where each switch that keeps "merge it" from merging is changed. */
const NOT_MERGING_SETTINGS: Record<NonNullable<NotMerging["setting"]>, { label: string; target: string }> = {
  pause_sail: { label: "Open Pause Sail", target: "sail.automations.pause-sail" },
  merge_ready_prs: { label: "Open Merge ready PRs", target: `sail.automations.${SAIL_MERGE_EPIC_PRS}` },
};

/** The operations a task picks its own model for, one row each, in the order a task meets them. */
const OPERATION_ROWS: ReadonlyArray<{ op: TaskOperationId; label: string; hint: string }> = [
  {
    op: "taskRun",
    label: "Start task",
    hint: "The model Start planned tasks runs this task on, and where; Orchestrate's Task sessions use it too when they restart it. Inherit uses Sail's, then the task's suggested model",
  },
  {
    op: "prFix",
    label: "Fix PR",
    hint: "The model Fix PRs fixes this task's pull request with when it starts its own session, and where. A nudge into the task's live thread keeps that thread's model",
  },
  {
    op: "customTask",
    label: "Automations",
    hint: "The model your custom automations run this task on, and where, in place of each automation's own",
  },
];

/**
 * What Sail may do with this task, and the task's other automation settings, as the first part of its Sail
 * section: the chips (start it / merge it), its PR reviewers and its own model for each of Sail's runs on it.
 * Auto-review and the reviewer model are in Local review; Priority and For a person are in Details. Only tasks have
 * these, so an epic's panel leaves them out, and so does a task for a person: Sail, review and merge don't apply
 * to it.
 */
export function SailFlags({ task }: { task: TaskDetail }) {
  const { mutate: updateTask } = useUpdateTask();
  const { mutate: editReviewers } = useEditPrReviewers();
  const settings = useSettings().data;
  const globalReview = settings?.autoReview ?? false;
  const change = (next: AutomationChange, onError?: () => void) =>
    updateTask({ id: task.id, ...automationUpdate(next, globalReview, task) }, onError ? { onError } : undefined);
  const may = mayState(task, globalReview);
  if (task.manual) return null;
  return (
    <div className="flex flex-col gap-1 px-1.5 pb-1">
      <Row label="Sail may" hint="What Sail and agents may do with this task without a person">
        <div role="group" aria-label="Sail may" className="flex flex-wrap gap-1.5">
          {MAY_FLAGS.map(({ flag, label, hint }) => (
            <button
              key={flag}
              type="button"
              aria-pressed={may[flag]}
              title={hint}
              className={cn(
                "cursor-pointer rounded-full border px-2.5 py-0.5 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                may[flag]
                  ? "border-info/40 bg-info/12 text-info-foreground"
                  : "border-border/60 text-muted-foreground hover:bg-accent/40 hover:text-foreground",
              )}
              onClick={() => change({ setting: "may", flag, on: !may[flag] })}
            >
              {label}
            </button>
          ))}
        </div>
      </Row>
      {task.notMerging ? <NotMergingNote notMerging={task.notMerging} /> : null}
      <Row
        label="PR reviewers"
        hint="How many independent reviewers Review PRs runs on this task's pull request, or which models"
      >
        <PrReviewersControl task={task} onChange={(picked) => editReviewers({ id: task.id, change: picked })} />
      </Row>
      {OPERATION_ROWS.map(({ op, label, hint }) => (
        <Row key={op} label={label} hint={hint}>
          <TaskOperationPicker
            task={task}
            op={op}
            label={label}
            onChange={(choice, onError) => change({ setting: "operationModel", op, choice }, onError)}
          />
        </Row>
      ))}
    </div>
  );
}

/** Why Sail isn't merging its PR, under the chips and in line with them. The server words it (whyNotMerging). */
function NotMergingNote({ notMerging: { reason, setting, orElse } }: { notMerging: NotMerging }) {
  const openSettings = useOpenSettings();
  const link = setting ? NOT_MERGING_SETTINGS[setting] : null;
  return (
    <p className="ps-26 pb-0.5 text-xs wrap-anywhere text-muted-foreground">
      Not merging yet: {reason}.{orElse ? ` Merge it yourself, or ${orElse}.` : null}
      {link ? (
        <>
          {" "}
          <button
            type="button"
            className="cursor-pointer rounded-sm text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => openSettings(link.target, { highlight: true })}
          >
            {link.label}
          </button>
        </>
      ) : null}
    </p>
  );
}

export function Row({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
  const hintId = useId();
  return (
    // The hint is also the mouse tooltip; describing the group makes it reach keyboard and screen-reader users.
    <div
      role="group"
      aria-label={label}
      aria-describedby={hintId}
      className="flex min-h-6 items-center gap-2"
      title={hint}
    >
      <h4 className="w-24 shrink-0 text-2xs text-muted-foreground/80 select-none">{label}</h4>
      {children}
      <span id={hintId} className="sr-only">
        {hint}
      </span>
    </div>
  );
}

/**
 * The task's reviewer model, for the reviewer subagent and the board reviewer, in the Local review section. Inherit
 * follows the project's, then the board's, and says what that comes down to for this task.
 */
export function ReviewModelPicker({
  task,
  onChange,
}: {
  task: TaskDetail;
  onChange: (next: ModelChoice | null) => void;
}) {
  const settings = useSettings().data;
  const project = useBoard().data?.projects.find((p) => p.id === task.projectId);
  if (!settings) return null;
  const ctx = { task, projectOverride: project?.reviewModel ?? null, taskOverride: task.reviewModel };
  // The override drives the board reviewer too, which needs more of its provider than the subagent does.
  const board = resolvesTo("boardReviewer", ctx, settings);
  return (
    <>
      <ModelChoicePicker
        op="reviewer"
        value={task.reviewModel}
        inherit={{ label: "Inherit", detail: inheritDetail("reviewer", { ...ctx, taskOverride: null }, settings) }}
        ariaLabel="Reviewer model for this task"
        size="xs"
        className="-ms-1.75 min-w-28"
        onChange={(next) => onChange(overrideValue(next))}
      />
      {board.ok ? null : (
        <span title={`Board reviewer: ${board.text}`} className="flex text-warning">
          <TriangleAlertIcon aria-hidden className="size-3.5" />
          <span className="sr-only">Board reviewer: {board.text}</span>
        </span>
      )}
    </>
  );
}
