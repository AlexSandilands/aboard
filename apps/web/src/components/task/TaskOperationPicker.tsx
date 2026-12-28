import {
  SAIL_FIX_PRS,
  SAIL_START_PLANNED,
  ModelChoice as ModelChoiceSchema,
  RunnerChoice,
  sameTaskOperationChoice,
  type TaskDetail,
  type TaskOperationChoice,
  type TaskOperationId,
} from "@repo/contracts";
import { useState } from "react";
import { entryFor } from "~/components/sail/sail.logic";
import { setOption } from "~/components/handoff/handoff.logic";
import { inheritDetail, resolvesTo } from "~/components/models/choicePicker.logic";
import { EffortColumn } from "~/components/models/EffortColumn";
import { ModelChoicePicker } from "~/components/models/ModelChoicePicker";
import { t3EffortColumn, t3PickerModel, t3SelectionForKey } from "~/components/models/t3Picker.logic";
import { useMachineT3Ready } from "~/state/fleet";
import {
  useSailEpicScope,
  useSailOverview,
  useSailScope,
  useOperationSettings,
  useSettingsSelect,
  useT3ModelCatalog,
} from "~/state/queries";
import {
  choiceForModel,
  inheritRunner,
  inheritText,
  pickerValue,
  runsSuffix,
  t3Choice,
} from "./taskOperationPicker.logic";
import { cn } from "~/lib/utils";
import { QUIET_CONTROL, valueInk } from "~/components/shared/OneRow";

/** The automation whose runs an operation is, when one is: custom automations each have their own. */
const AUTOMATION_OF: Record<TaskOperationId, string | null> = {
  taskRun: SAIL_START_PLANNED,
  prFix: SAIL_FIX_PRS,
  customTask: null,
};

/** The automation's config where the server reads it for the task: its epic's scope, else its project's. */
function useAutomationConfig(task: TaskDetail, key: string | null): Record<string, unknown> | null {
  const automation = useSailOverview().data?.automations.find((a) => a.key === key);
  const epicId = task.parent?.id ?? null;
  const projectScope = useSailScope(task.projectId, key !== null && epicId === null).data;
  const epicScope = useSailEpicScope(task.projectId, epicId ?? "", key !== null && epicId !== null).data;
  if (!automation) return null;
  return {
    ...automation.defaults,
    ...entryFor(epicId === null ? projectScope : epicScope, automation).effectiveConfig,
  };
}

/**
 * The task's own pick for one of Sail's operations on it: the board's model picker, whose CLI models add where they
 * run (headless or in a terminal), and a T3 Code tab that opens T3's own picker in the popup's place. Inherit takes the
 * automation's model and runner at the task's scope.
 */
export function TaskOperationPicker({
  task,
  op,
  label,
  onChange,
}: {
  task: TaskDetail;
  op: TaskOperationId;
  label: string;
  /** Saves the pick; `onError` runs when the save fails. */
  onChange: (next: TaskOperationChoice | null, onError: () => void) => void;
}) {
  const settings = useOperationSettings(op);
  const t3Offered = useSettingsSelect((s) => s.providers.some((p) => p.id === "t3-code" && p.enabled)) ?? false;
  // T3 Code is a machine's: its models are read from one whose T3 Code is connected.
  const t3Ready = useMachineT3Ready(t3Offered);
  const saved = task.operationModels?.[op] ?? null;
  // The board's echo of a change comes back over SSE. Until it does, the pick shows as made, and a second pick right
  // after the first (an effort, then Runs) builds on it rather than on the saved one. Compared by value, so an echo of
  // some other change to the task keeps it; a failed save drops it.
  const [pending, setPending] = useState<{ over: typeof saved; next: TaskOperationChoice | null } | null>(null);
  // Once the saved pick moves (the echo, or a change from elsewhere), the pending one is done with: dropped, so a later
  // return to the old value can't bring it back.
  if (pending && !sameTaskOperationChoice(pending.over, saved)) setPending(null);
  const choice = pending && sameTaskOperationChoice(pending.over, saved) ? pending.next : saved;
  const pick = (next: TaskOperationChoice | null) => {
    const made = { over: saved, next };
    setPending(made);
    onChange(next, () => setPending((p) => (p === made ? null : p)));
  };
  const picked = choice && "t3" in choice ? choice.t3 : null;
  // T3's catalog is fetched once its frame opens (or opens on a T3 pick), not for every picker in the panel.
  const [wantCatalog, setWantCatalog] = useState(false);
  const catalog = useT3ModelCatalog(t3Offered && t3Ready && wantCatalog);
  const config = useAutomationConfig(task, AUTOMATION_OF[op]);
  if (!settings) return null;
  const automationModel = ModelChoiceSchema.safeParse(config?.modelChoice).data;
  const inherited = { task, automation: [automationModel] };
  const configured = config ? (RunnerChoice.safeParse(config.runner).data ?? null) : null;
  const runner = inheritRunner(op, inherited, settings, configured);
  const detail = inheritDetail(op, inherited, settings);
  const t3Reason = t3Ready
    ? null
    : "Connect T3 Code on one of your machines under Settings → Cortex to pick its models.";
  return (
    <ModelChoicePicker
      op={op}
      value={pickerValue(choice)}
      inherit={{ label: "Inherit", detail: inheritText(detail, runner) }}
      ariaLabel={`${label} model for this task${!choice ? ", inherited" : ""}`}
      size="xs"
      className={cn(QUIET_CONTROL, valueInk(!!choice))}
      suffix={runsSuffix(choice)}
      display={
        picked
          ? { label: picked.label, icon: { kind: "t3code" }, suffix: null }
          : !choice && resolvesTo(op, { task, automation: [automationModel] }, settings).ok
            ? // "Inherit" says nothing about what will run, so it is named, still marked as inherited.
              { label: inheritText(detail, runner), icon: { kind: "inherit" }, suffix: null }
            : null
      }
      onChange={(next) => pick(choiceForModel(next))}
      {...(t3Offered
        ? {
            drillIn: {
              tab: {
                id: "t3-code",
                label: "T3 Code: a T3 thread, on T3's models",
                icon: { kind: "t3code" },
                disabledReason: t3Reason,
                notice: null,
                warning: null,
                settingsTarget: null,
                typed: false,
              },
              selected: picked !== null && t3Reason === null,
              title: "T3 Code",
              onEnter: () => setWantCatalog(true),
              loading: catalog.isFetching,
              emptyLabel: catalog.error
                ? `Couldn't read T3 Code's models: ${catalog.error.message}`
                : "No models found",
              model: () =>
                catalog.data
                  ? t3PickerModel(catalog.data, picked?.selection ?? null)
                  : { tabs: [], rows: [], selectedKey: null },
              onPick: (row) => {
                if (!catalog.data) return;
                const next = t3SelectionForKey(catalog.data, picked?.selection ?? null, row.key);
                if (next) pick(t3Choice(catalog.data, next));
              },
              renderEffortColumn: () => {
                const data = catalog.data;
                const selection = picked?.selection ?? null;
                return data ? (
                  <EffortColumn
                    column={t3EffortColumn(data, selection)}
                    onPick={(id, value) => {
                      if (selection && value !== null) pick(t3Choice(data, setOption(selection, id, value)));
                    }}
                    onToggle={(id, checked) => {
                      if (selection) pick(t3Choice(data, setOption(selection, id, checked)));
                    }}
                  />
                ) : null;
              },
            },
          }
        : {})}
    />
  );
}
