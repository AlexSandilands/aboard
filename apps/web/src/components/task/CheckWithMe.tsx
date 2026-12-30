import {
  CHECK_CHOICES,
  checkChoice,
  checkChoices,
  checkFlags,
  isCheckChosen,
  type CheckChoice,
  type CheckFields,
  type TaskSummary,
} from "@repo/contracts";

import { QUIET_CONTROL, valueInk } from "~/components/shared/OneRow";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { cn } from "~/lib/utils";
import { explainsNewTaskCheck } from "./checkWithMe.logic";

/** The setting's name wherever it is shown. */
export const CHECK_WITH_ME = "Check with me";

/** What the setting is for, behind its info button. */
export const CHECK_WITH_ME_INFO =
  "When an agent stops for you. You can change it at any time. With Never, the pull request may merge into main without you: by Sail's Merge ready PRs (with Into main on) or an agent's merge_task_pr.";

/** A choice as a list offers it: its name, and what it means under it. */
export function CheckChoiceText({ choice }: { choice: CheckChoice }) {
  const { label, hint } = CHECK_CHOICES[choice];
  return (
    <span className="block max-w-72 py-0.5">
      <span className="block">{label}</span>
      <span className="block text-xs leading-4 text-muted-foreground">{hint}</span>
    </span>
  );
}

/** When a task checks with you: a drop-down of the choices this task has. */
export function CheckWithMeSelect({
  task,
  onChange,
  className,
}: {
  task: CheckFields;
  onChange: (choice: CheckChoice) => void;
  className?: string;
}) {
  const choices = checkChoices(task);
  return (
    <Select
      value={checkChoice(task)}
      items={choices.map((value) => ({ value, label: CHECK_CHOICES[value].label }))}
      onValueChange={(value) => {
        if (value) onChange(value);
      }}
    >
      <SelectTrigger
        size="xs"
        aria-label={CHECK_WITH_ME}
        className={cn(QUIET_CONTROL, valueInk(isCheckChosen(task)), className)}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false} matchTriggerWidth={false}>
        {choices.map((choice) => (
          <SelectItem key={choice} value={choice}>
            <CheckChoiceText choice={choice} />
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/**
 * The choice for a task that isn't there yet, on a line of its own; `check` is null until one is picked. Explained only
 * when the task merges without you: the list says what each choice means.
 */
export function NewTaskCheck({
  epic,
  check,
  onChange,
}: {
  /** The epic it goes into, if any: with a branch of its own, it has other choices. */
  epic: TaskSummary | undefined;
  check: CheckChoice | null;
  onChange: (choice: CheckChoice) => void;
}) {
  const task: CheckFields = { integrationBranch: epic?.integrationBranch ?? null, ...(check ? checkFlags(check) : {}) };
  const choice = checkChoice(task);
  return (
    <div role="group" aria-label={CHECK_WITH_ME} className="px-1 text-xs text-muted-foreground">
      <div className="flex items-center justify-between gap-3">
        <span>{CHECK_WITH_ME}</span>
        <CheckWithMeSelect task={task} onChange={onChange} />
      </div>
      {explainsNewTaskCheck(choice) ? <p>{CHECK_CHOICES[choice].hint}</p> : null}
    </div>
  );
}
