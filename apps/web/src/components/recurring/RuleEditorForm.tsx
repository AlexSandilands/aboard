import { RECURRING_NAME_MAX } from "@repo/contracts";
import { type ReactNode, useState } from "react";
import { EditorFooter, EditorHeader, EditorPanel, EditorTitle } from "~/components/settings/EditorFrame";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useCreateRecurringRule, useUpdateRecurringRule } from "~/state/recurring";
import { clockName } from "~/lib/boardClock.logic";
import { useBoardClock } from "~/state/queries";
import { formToInput, WEEKDAYS, type RuleForm } from "./recurring.logic";

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-foreground/80">{label}</span>
      {children}
      {hint ? <span className="text-2xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

/**
 * The body of the recurring rule editor: a header, the fields and Save. It is a settings sub-page.
 * `ruleId` is null for a new rule. `onDone` runs after a save, `onCancel` on Cancel.
 */
export function RuleEditorForm({
  projectId,
  ruleId,
  initial,
  onDone,
  onCancel,
}: {
  projectId: string;
  ruleId: string | null;
  initial: RuleForm;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [form, setForm] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const clock = useBoardClock();
  const create = useCreateRecurringRule(projectId);
  const update = useUpdateRecurringRule();
  const pending = create.isPending || update.isPending;
  const patch = (next: Partial<RuleForm>) => setForm((current) => ({ ...current, ...next }));

  const save = () => {
    const result = formToInput(form);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError(null);
    const done = { onSuccess: onDone };
    if (ruleId) update.mutate({ id: ruleId, ...result.input }, done);
    else create.mutate(result.input, done);
  };

  return (
    <>
      <EditorHeader>
        <EditorTitle>{ruleId ? "Edit recurring task" : "New recurring task"}</EditorTitle>
        <p className="text-sm text-muted-foreground">
          Creates a task on a schedule. It waits while the task it made last time is still open, so a chore nobody has
          done doesn&apos;t pile up.
        </p>
      </EditorHeader>
      <EditorPanel className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input
              autoFocus
              size="sm"
              aria-label="Rule name"
              maxLength={RECURRING_NAME_MAX}
              value={form.name}
              placeholder="Weekly dependency bumps"
              onChange={(event) => patch({ name: event.currentTarget.value })}
            />
          </Field>
        </div>

        <Field label="Task title" hint="{{date}} becomes the day it is made, and {{project}} the project's name.">
          <Input
            size="sm"
            spellCheck
            aria-label="Task title"
            value={form.taskTitle}
            placeholder="Bump dependencies {{date}}"
            onChange={(event) => patch({ taskTitle: event.currentTarget.value })}
          />
        </Field>
        <Field label="Details">
          <Textarea
            aria-label="Task details"
            className="min-h-28"
            value={form.details}
            placeholder="What to do, for you or the agent that picks it up."
            onChange={(event) => patch({ details: event.currentTarget.value })}
          />
        </Field>
        <Field label="Labels" hint="Separated by commas.">
          <Input
            size="sm"
            aria-label="Task labels"
            value={form.labels}
            placeholder="deps, chore"
            onChange={(event) => patch({ labels: event.currentTarget.value })}
          />
        </Field>

        <Field label="Repeats">
          <ToggleGroup
            aria-label="Repeat"
            value={[form.kind]}
            onValueChange={(next) => {
              const kind = next[0];
              if (kind === "weekly" || kind === "every") patch({ kind });
            }}
          >
            <Toggle value="weekly">On weekdays</Toggle>
            <Toggle value="every">Every few days</Toggle>
          </ToggleGroup>
        </Field>

        {form.kind === "weekly" ? (
          <Field label="Days">
            <ToggleGroup
              multiple
              aria-label="Weekdays"
              value={form.days.map(String)}
              onValueChange={(next) => patch({ days: next.map(Number) })}
            >
              {WEEKDAYS.map((day) => (
                <Toggle key={day.value} value={String(day.value)} aria-label={day.long}>
                  {day.short}
                </Toggle>
              ))}
            </ToggleGroup>
          </Field>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Every (days)">
              <Input
                size="sm"
                type="number"
                min={1}
                max={365}
                aria-label="Repeat every N days"
                value={form.everyDays}
                onChange={(event) => patch({ everyDays: event.currentTarget.value })}
              />
            </Field>
            <Field label="Starting" hint="Counted from this day.">
              <Input
                size="sm"
                type="date"
                aria-label="Start date"
                value={form.startDate}
                onChange={(event) => patch({ startDate: event.currentTarget.value })}
              />
            </Field>
          </div>
        )}

        <Field
          label="At"
          hint={`${clockName(clock)}. If the board was off at that time, one task is made when it is back.`}
        >
          <Input
            size="sm"
            type="time"
            aria-label="Time of day"
            className="sm:w-36"
            value={form.time}
            onChange={(event) => patch({ time: event.currentTarget.value })}
          />
        </Field>

        <div className="flex items-start justify-between gap-4">
          <span className="space-y-0.5">
            <span className="block text-sm font-medium">Flag for Sail</span>
            <span className="block text-xs text-muted-foreground">
              On, its tasks go to Planned with the Sail flag, so Start planned tasks can start them. Off, they go to
              Backlog.
            </span>
          </span>
          <Switch
            aria-label="Flag for Sail"
            checked={form.flagSail}
            onCheckedChange={(checked) => patch({ flagSail: checked })}
          />
        </div>
        <div className="flex items-start justify-between gap-4">
          <span className="space-y-0.5">
            <span className="block text-sm font-medium">Enabled</span>
            <span className="block text-xs text-muted-foreground">
              A paused rule makes nothing, and doesn&apos;t catch up on slots it missed when it is switched on again.
            </span>
          </span>
          <Switch
            aria-label="Enabled"
            checked={form.enabled}
            onCheckedChange={(checked) => patch({ enabled: checked })}
          />
        </div>

        {error ? (
          <p role="alert" className="text-xs text-destructive-foreground">
            {error}
          </p>
        ) : null}
      </EditorPanel>
      <EditorFooter>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button busy={pending} onClick={save}>
          {ruleId ? "Save rule" : "Create rule"}
        </Button>
      </EditorFooter>
    </>
  );
}
