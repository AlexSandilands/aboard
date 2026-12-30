import { OPERATIONS, type BoardOperationId, type ModelChoice } from "@repo/contracts";
import { CircleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";
import { resolvesTo } from "~/components/models/choicePicker.logic";
import { ModelChoicePicker } from "~/components/models/ModelChoicePicker";
import {
  boardPickerRows,
  boardPickerValue,
  boardUpdate,
  OPERATION_DESCRIPTIONS,
} from "~/components/models/operations.logic";
import { useUpdateSettings } from "~/state/mutations";
import { useOperationSettings } from "~/state/queries";
import { CONTROL_PICKER } from "./agents/SplitCard";
import { NeedsProvider } from "./NeedsProvider";
import { SettingsRow } from "./shell/settingsLayout";

/** The model an operation runs on, in the section of Settings the operation belongs to. */
export function OpModelRow({ op, title, status }: { op: BoardOperationId; title: string; status?: ReactNode }) {
  const settings = useOperationSettings(op);
  const { mutate } = useUpdateSettings();
  if (!settings) return null;
  const { unset, inherit } = boardPickerRows(op, settings);
  const line = resolvesTo(op, {}, settings);
  return (
    <SettingsRow
      id={`agents.operations.${op}`}
      title={title}
      info={OPERATION_DESCRIPTIONS[op]}
      status={
        <>
          {line.ok ? (
            <span className="block">{line.text}</span>
          ) : (
            <span className="flex items-start gap-1.5">
              <CircleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning/80 light:text-warning" />
              {line.providerFor === undefined ? (
                <span>{line.text}</span>
              ) : (
                <NeedsProvider providerFor={line.providerFor} />
              )}
            </span>
          )}
          {line.ok && line.note ? <span className="block text-faint-80">{line.note}</span> : null}
          {status}
        </>
      }
      control={
        <ModelChoicePicker
          op={op}
          value={boardPickerValue(op, settings.operationModels)}
          unset={unset}
          inherit={inherit}
          ariaLabel={`${OPERATIONS[op].label} model`}
          size="sm"
          className={CONTROL_PICKER}
          onChange={(next: ModelChoice | null) => mutate({ operationModels: boardUpdate(op, next) })}
        />
      }
    />
  );
}
