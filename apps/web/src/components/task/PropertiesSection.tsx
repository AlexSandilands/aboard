import {
  describeRunModel,
  MODEL_TIERS,
  ModelTier,
  modelTierDescription,
  resolveTaskModel,
  type TaskDetail,
} from "@repo/contracts";
import { XIcon } from "lucide-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { QUIET_CONTROL, SettingRow, valueInk } from "~/components/shared/OneRow";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Select, SelectButton, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";
import { useUpdateTask } from "~/state/mutations";
import { useSettings } from "~/state/queries";
import { dueDateLabel, dueStateClassName, dueStateOf, dueStateText } from "./dueDate.logic";
import { TargetBranchField } from "./TargetBranchPicker";
import { TaskSection } from "./TaskSection";

/** What is set on the task itself. What Sail may do with it is in Sail. */
export function PropertiesSection({ task }: { task: TaskDetail }) {
  const epic = task.kind === "epic";
  return (
    <TaskSection title="Properties">
      <SuggestedModelField task={task} />
      {epic ? null : <DueDateField task={task} />}
      {epic ? null : <TaskSwitches task={task} />}
      <TargetBranchField task={task} />
    </TaskSection>
  );
}

const NO_TIER = "none";
const TIER_ITEMS = [{ value: NO_TIER, label: "None" }, ...MODEL_TIERS.map((t) => ({ value: t.value, label: t.label }))];

/**
 * The model tier the planner suggested for implementing the task, which the user can change or clear, and the custom
 * model one of its labels picks over the tier, when one does.
 */
function SuggestedModelField({ task }: { task: TaskDetail }) {
  const { mutate: updateTask } = useUpdateTask();
  const settings = useSettings().data;
  const modelTiers = settings?.modelTiers;
  const suggestion = task.suggestedModel;
  const mapped = suggestion && modelTiers ? modelTierDescription(modelTiers, suggestion.tier) : null;
  const picked = settings ? resolveTaskModel(task, settings) : null;
  const byLabel = picked?.source === "label" ? picked : null;
  const labelNote = byLabel ? (
    <p className="mt-1 text-xs leading-snug text-muted-foreground">
      Runs on {describeRunModel({ ...byLabel, source: "tier" })}, picked by its label {byLabel.label}
      {suggestion ? " over the tier" : ""}. An automation set to a model of its own still uses that.
    </p>
  ) : null;
  return (
    <SettingRow
      name="Suggested model"
      info="The model a session that works on this task starts on"
      detail={
        mapped || labelNote ? (
          <>
            {mapped}
            {labelNote}
          </>
        ) : null
      }
    >
      <Select
        items={TIER_ITEMS}
        value={suggestion?.tier ?? NO_TIER}
        onValueChange={(value) => {
          const tier = ModelTier.safeParse(value);
          if ((tier.success ? tier.data : null) === (suggestion?.tier ?? null)) return;
          // A reason explains the planner's tier; it doesn't carry over to one the user picked.
          updateTask({ id: task.id, suggestedModel: tier.success ? { tier: tier.data } : null });
        }}
      >
        <SelectTrigger
          size="xs"
          className={cn(QUIET_CONTROL, valueInk(!!suggestion))}
          aria-label="Suggested model tier"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {TIER_ITEMS.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </SettingRow>
  );
}

/** Priority and For a person: what the task is, not what Sail may do with it. */
function TaskSwitches({ task }: { task: TaskDetail }) {
  const { mutate: updateTask } = useUpdateTask();
  return (
    <>
      <SettingRow name="Priority" info="Show the task in the priority lane above every project; Sail starts it first">
        <Switch
          size="sm"
          checked={task.priority}
          aria-label="Priority"
          // The actions menu doesn't offer priority on an archived task either.
          disabled={task.archivedAt !== null}
          onCheckedChange={(priority) => updateTask({ id: task.id, priority })}
        />
      </SettingRow>
      <SettingRow name="For a person" info="A to-do for a person: it needs no plan, and agents and Sail leave it alone">
        <Switch
          size="sm"
          checked={task.manual}
          aria-label="For a person"
          onCheckedChange={(manual) => updateTask({ id: task.id, manual })}
        />
      </SettingRow>
    </>
  );
}

/**
 * The optional due date, in words as the other values are; the browser's own field takes its place while it is picked.
 * Reads amber when due today and red when overdue.
 */
function DueDateField({ task }: { task: TaskDetail }) {
  const { mutate: updateTask } = useUpdateTask();
  const readOnly = useReadOnly();
  const [picking, setPicking] = useState(false);
  // Takes the focus back from the field and the × as they go away.
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { dueDate } = task;
  const state = dueDate ? dueStateOf(dueDate) : null;
  return (
    <SettingRow name="Due date" info="When the task should be done">
      {picking ? (
        <Input
          autoFocus
          size="sm"
          type="date"
          aria-label="Due date"
          min="0001-01-01"
          max="9999-12-31"
          className="w-auto"
          defaultValue={dueDate ?? ""}
          onChange={(event) => {
            const next = event.currentTarget.value;
            if (next && next !== dueDate) updateTask({ id: task.id, dueDate: next });
          }}
          onBlur={() => setPicking(false)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            flushSync(() => setPicking(false));
            buttonRef.current?.focus();
          }}
        />
      ) : (
        <span className="flex items-center gap-1">
          {dueDate ? (
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label="Clear due date"
              onClick={() => {
                buttonRef.current?.focus();
                updateTask({ id: task.id, dueDate: null });
              }}
            >
              <XIcon />
            </Button>
          ) : null}
          <SelectButton
            size="xs"
            ref={buttonRef}
            disabled={readOnly}
            aria-label={`Due date: ${dueDate ? dueDateLabel(dueDate) : "none"}`}
            className={cn(QUIET_CONTROL, valueInk(!!dueDate), state && state !== "later" && dueStateClassName(state))}
            onClick={() => setPicking(true)}
          >
            {!dueDate || !state
              ? "None"
              : state === "later"
                ? dueDateLabel(dueDate)
                : `${dueStateText(state)} · ${dueDateLabel(dueDate)}`}
          </SelectButton>
        </span>
      )}
    </SettingRow>
  );
}
