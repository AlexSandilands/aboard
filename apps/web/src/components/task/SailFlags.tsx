import {
  checkChoice,
  overrideValue,
  SAIL_MERGE_EPIC_PRS,
  type ModelChoice,
  type NotMerging,
  type NotStarting,
  type TaskDetail,
  type TaskOperationId,
} from "@repo/contracts";
import { useState, type ReactNode } from "react";

import { inheritDetail, resolvesTo } from "~/components/models/choicePicker.logic";
import { ModelChoicePicker } from "~/components/models/ModelChoicePicker";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { Switch } from "~/components/ui/switch";
import { useReadOnly } from "~/state/connection";
import { useEditPrReviewers, useRetrySailRun, useUpdateTask } from "~/state/mutations";
import { useBoardProject, useSettings, useSettingsSelect } from "~/state/queries";
import { cn } from "~/lib/utils";
import { automationUpdate, mayState, type AutomationChange } from "./automation.logic";
import { gateNotice } from "~/components/sail/gate.logic";
import { PartHeading, QUIET_CONTROL, SettingRow, valueInk, WarningLine } from "~/components/shared/OneRow";
import { CHECK_WITH_ME, CHECK_WITH_ME_INFO, CheckWithMeSelect } from "./CheckWithMe";
import { checkDetail } from "./checkWithMe.logic";
import { useRemoveTaskLink } from "./LinksSection";
import { notStartingHelp } from "./notStarting.logic";
import { PrReviewersControl } from "./PrReviewersControl";
import { SignOffLine } from "./SignOff";
import { otherBlocker, signOffAsks } from "./signOff.logic";
import { TaskOperationPicker } from "./TaskOperationPicker";
import type { SettingsTarget } from "~/components/settings/shell/settingsIndex.logic";

/** Where each switch that keeps a task from merging by itself is changed. */
const NOT_MERGING_SETTINGS: Record<NonNullable<NotMerging["setting"]>, { label: string; target: SettingsTarget }> = {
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
 * What Sail may do with this task: a switch for starting it, and when it checks with the user, each with how it stands on
 * this task under it, then who does the work. Nearly every task takes that from Sail, so it is one folded line that says so, which opens
 * by itself where the task picks its own. Auto-review and the reviewer model are in Reviews; Priority and For a
 * person are in Properties. Only tasks have these, so an epic leaves them out, and so does a task for a person: Sail,
 * review and merge don't apply to it.
 */
export function SailFlags({ task, notStarting }: { task: TaskDetail; notStarting: NotStarting | null }) {
  const { mutate: updateTask } = useUpdateTask();
  const { mutate: editReviewers } = useEditPrReviewers();
  const [choice, setChoice] = useState<boolean | null>(null);
  const globalReview = useSettingsSelect((settings) => settings.autoReview) ?? false;
  const change = (next: AutomationChange, onError?: () => void) =>
    updateTask({ id: task.id, ...automationUpdate(next, globalReview, task) }, onError ? { onError } : undefined);
  const may = mayState(task, globalReview);
  if (task.manual) return null;
  const own = OPERATION_ROWS.filter(({ op }) => task.operationModels?.[op]).length + (task.prReviewers ? 1 : 0);
  const open = choice ?? own > 0;
  const notice = gateNotice(task);
  // That it is approved is in the section's header; here is only what approving it still leaves to do.
  const asks = signOffAsks(task);
  const blocker = otherBlocker(task);
  const approval = notice && !notice.needed ? notice.go : null;
  return (
    <>
      <SettingRow
        name="Sail may start it"
        info="Start planned tasks may start this task once it is planned"
        detail={approval}
        below={notStarting ? <NotStartingLine taskId={task.id} notStarting={notStarting} /> : null}
      >
        <Switch
          size="sm"
          checked={may.start}
          aria-label="Sail may start it"
          onCheckedChange={(on) => change({ setting: "may", flag: "start", on })}
        />
      </SettingRow>
      <SettingRow
        name={CHECK_WITH_ME}
        info={CHECK_WITH_ME_INFO}
        detail={checkDetail(checkChoice(task))}
        below={
          blocker || asks.length > 0 ? (
            <span className="flex flex-col gap-1.5">
              {asks.map((ask) => (
                <SignOffLine key={ask.linkId} taskId={task.id} ask={ask} named />
              ))}
              {blocker ? (
                <WarningLine>
                  <NotMergingText notMerging={blocker} />
                </WarningLine>
              ) : null}
            </span>
          ) : null
        }
      >
        <CheckWithMeSelect task={task} onChange={(check) => change({ setting: "check", choice: check })} />
      </SettingRow>
      <PartHeading
        title="Reviewers and models"
        open={open}
        onToggle={() => setChoice(!open)}
        end={<span className="shrink-0">{own ? `${own} set here` : "Inherited"}</span>}
      />
      {open ? (
        <>
          <SettingRow
            name="PR reviewers"
            info="How many independent reviewers Review PRs runs on this task's pull request, or which models"
          >
            <PrReviewersControl task={task} onChange={(picked) => editReviewers({ id: task.id, change: picked })} />
          </SettingRow>
          {OPERATION_ROWS.map(({ op, label, hint }) => (
            <SettingRow key={op} name={label} info={hint}>
              <TaskOperationPicker
                task={task}
                op={op}
                label={label}
                onChange={(picked, onError) => change({ setting: "operationModel", op, choice: picked }, onError)}
              />
            </SettingRow>
          ))}
        </>
      ) : null}
    </>
  );
}

/** A button within a sentence. */
function TextButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      className="cursor-pointer rounded-sm text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/** Why Sail isn't starting the task, and what helps. The server words the reason (whyNotStarting). */
function NotStartingLine({ taskId, notStarting }: { taskId: string; notStarting: NotStarting }) {
  const openSettings = useOpenSettings();
  const removeLink = useRemoveTaskLink(taskId);
  const retry = useRetrySailRun();
  const readOnly = useReadOnly();
  const { text, action } = notStartingHelp(notStarting);
  const press = () => {
    if (action?.kind === "settings") openSettings(action.target, { highlight: true });
    if (action?.kind === "unlink") removeLink(action.linkId);
    if (action?.kind === "retry" && !retry.isPending) retry.mutate(action.runId);
  };
  return (
    <WarningLine>
      <span className="font-medium text-foreground/85">Not starting yet:</span> {notStarting.reason}.
      {text ? ` ${text}` : null}
      {action && (action.kind === "settings" || !readOnly) ? (
        <>
          {" "}
          <TextButton onClick={press}>{action.label}</TextButton>
        </>
      ) : null}
    </WarningLine>
  );
}

/** Why Sail isn't merging the task's PR. The server words it (whyNotMerging). */
export function NotMergingText({ notMerging: { reason, setting, orElse } }: { notMerging: NotMerging }) {
  const openSettings = useOpenSettings();
  const link = setting ? NOT_MERGING_SETTINGS[setting] : null;
  return (
    <>
      <span className="font-medium text-foreground/85">Not merging yet:</span> {reason}.
      {orElse ? ` Merge it yourself, or ${orElse}.` : null}
      {link ? (
        <>
          {" "}
          <TextButton onClick={() => openSettings(link.target, { highlight: true })}>{link.label}</TextButton>
        </>
      ) : null}
    </>
  );
}

/**
 * The task's reviewer model, for the reviewer subagent and the board reviewer, in the Reviews section. Inherit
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
  const project = useBoardProject(task.projectId);
  if (!settings) return null;
  const ctx = { task, projectOverride: project?.reviewModel ?? null, taskOverride: task.reviewModel };
  const inherited = inheritDetail("reviewer", { ...ctx, taskOverride: null }, settings);
  return (
    <ModelChoicePicker
      op="reviewer"
      value={task.reviewModel}
      inherit={{ label: "Inherit", detail: inherited }}
      ariaLabel={`Reviewer model for this task${task.reviewModel ? "" : ", inherited"}`}
      size="xs"
      className={cn(QUIET_CONTROL, valueInk(!!task.reviewModel))}
      display={
        task.reviewModel || !resolvesTo("reviewer", { ...ctx, taskOverride: null }, settings).ok
          ? null
          : { label: inherited, icon: { kind: "inherit" }, suffix: null }
      }
      onChange={(next) => onChange(overrideValue(next))}
    />
  );
}

/** What keeps the board's own reviewer from running this task's review: the picked model drives it too. */
export function useBoardReviewerProblem(task: TaskDetail): string | null {
  const settings = useSettings().data;
  const project = useBoardProject(task.projectId);
  if (!settings) return null;
  const board = resolvesTo(
    "boardReviewer",
    { task, projectOverride: project?.reviewModel ?? null, taskOverride: task.reviewModel },
    settings,
  );
  return board.ok ? null : board.text;
}
