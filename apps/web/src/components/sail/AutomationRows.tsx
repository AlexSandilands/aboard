import {
  INHERIT,
  parseModelChoice,
  ReviewSkillRef,
  type SailAutomation,
  type SailField,
  type SailScopeEntry,
} from "@repo/contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { skillOptions } from "~/components/review/review.logic";
import { inheritDetail } from "~/components/models/choicePicker.logic";
import { ModelChoicePicker } from "~/components/models/ModelChoicePicker";
import { ReviewSkillSelect } from "~/components/settings/ReviewSkillSelect";
import {
  SETTINGS_PICKER_WIDTH,
  SETTINGS_TEXT_WIDTH,
  SettingResetButton,
  SettingsRow,
  UnitInput,
} from "~/components/settings/shell/settingsLayout";
import { useSetSailScope } from "~/state/mutations";
import type { ScopeConfigEdit } from "~/state/shownChanges.logic";
import { useSailOverview, useSailScope, useSettings, useSkills } from "~/state/queries";
import { toastManager } from "~/components/ui/toast";
import { entryFor, fieldText, isClockTime, parseNumberField, stepNumberField, withConfigValue } from "./sail.logic";
import { fieldValueText } from "./automationList.logic";
import { changedReviewers, type ReviewersChange } from "./reviewers.logic";
import { ReviewersField } from "./ReviewersField";
import { TimeInput } from "./TimeInput";

/** Sets or clears one key of a scope's config, built from the latest saved config (see useSetSailScope). */
export type ConfigUpdate = (update: ScopeConfigEdit) => void;

export interface AutomationItem {
  automation: SailAutomation;
  entry: SailScopeEntry;
  onMode: (mode: SailScopeEntry["mode"]) => void;
  onConfig: ConfigUpdate;
  /** The same for what says it is done, or keeps itself on screen when it isn't: resolves once it is saved. */
  saveConfig: (...args: Parameters<ConfigUpdate>) => Promise<unknown>;
}

/**
 * Every automation at the board, with its entry there and the board's setters, or the message to show instead while
 * loading, on an error or with no automations. Where an automation runs below the board is the Where it runs widget's.
 */
export function useBoardAutomations() {
  const overview = useSailOverview();
  const scope = useSailScope(null);
  // Bumped when the server rejects a save, so the form controls drop the text it refused.
  const [rejected, setRejected] = useState(0);
  const set = useSetSailScope(null, () => setRejected((n) => n + 1));
  const automations = overview.data?.automations;
  const failed = overview.error ?? scope.error;
  // The forms send a scope's whole config, so they wait for the real entries rather than editing stand-ins.
  const loaded = automations && scope.data;
  if (!loaded) return { message: failed ? failed.message : "Loading automations...", items: [] };
  if (automations.length === 0) return { message: "No automations are installed yet.", items: [] };
  const items = automations.map((automation): AutomationItem => ({
    automation,
    entry: entryFor(scope.data, automation),
    onMode: (mode) => set.mutate({ automation: automation.key, mode }),
    onConfig: (config) => set.mutate({ automation: automation.key, config }),
    saveConfig: (config) => set.mutateAsync({ automation: automation.key, config }),
  }));
  return { message: null, items, rejected };
}

/**
 * One config field of an automation as a settings row: its label and help on the left, its control at the right edge
 * (a multiline field's under them, full width), and a reset beside the title while it is set at this scope.
 */
export function AutomationField({
  automation,
  field,
  entry,
  projectId,
  rejected,
  onConfig,
  description,
  info,
  status,
  defaults,
  alwaysReset = false,
  onReset,
  className,
  children,
}: {
  automation: SailAutomation;
  field: SailField;
  entry: SailScopeEntry;
  projectId: string | null;
  rejected: number;
  onConfig: ConfigUpdate;
  /** In place of the field's help, for a detail that explains it at more length (Merge ready PRs' targets). */
  description?: ReactNode;
  info?: ReactNode;
  status?: ReactNode;
  /**
   * What it is when not set here (fieldDefault). Given, the reset shows only while the value differs from it, its
   * tooltip names it, and setting it back to it by hand clears the key, so it follows the default again.
   */
  defaults?: { value: unknown };
  /** Show the reset even while unchanged: a single-field override's way back out (the model). */
  alwaysReset?: boolean;
  /** After the reset has cleared the key. */
  onReset?: () => void;
  className?: string;
  /** Shown under the row, e.g. an example. */
  children?: ReactNode;
}) {
  const overridden = field.key in entry.config;
  const value = field.key in entry.effectiveConfig ? entry.effectiveConfig[field.key] : automation.defaults[field.key];
  const isDefault = (next: unknown) =>
    defaults !== undefined && JSON.stringify(next ?? null) === JSON.stringify(defaults.value ?? null);
  const changed = overridden && !(defaults && isDefault(entry.config[field.key]));
  // The default saves as no key, so it follows the default when that changes. Clearing a key that isn't set here
  // changes nothing; for an empty field the control then puts the inherited value back.
  const save = (next: unknown) => {
    const kept = next === undefined || isDefault(next) ? undefined : next;
    if (kept === undefined && !overridden) return next !== undefined;
    onConfig((current) => withConfigValue(current, field.key, kept));
    return true;
  };
  // One change to the reviewers, made to the list as it is when it is saved.
  const changeReviewer = (reviewers: Extract<SailField, { kind: "reviewers" }>, change: ReviewersChange) =>
    onConfig((current, above) => {
      const next = changedReviewers({ ...above, ...current }, reviewers, change);
      return withConfigValue(current, field.key, isDefault(next) ? undefined : next);
    });
  // Fields drawn in this one's row (`inRowOf`): their controls sit before its own, and its reset resets them too.
  const companions = automation.fields.filter((f) => f.inRowOf === field.key);
  // A paired field set back to the automation's default counts as unchanged, as the row's own does.
  const atDefault = (f: SailField, next: unknown) =>
    JSON.stringify(next ?? null) === JSON.stringify(automation.defaults[f.key] ?? null);
  const companionSet = companions.some((f) => f.key in entry.config && !atDefault(f, entry.config[f.key]));
  const reset = () => {
    if (overridden || companionSet) {
      onConfig((current) =>
        [field, ...companions].reduce((config, f) => withConfigValue(config, f.key, undefined), current),
      );
    }
    onReset?.();
  };
  const own =
    field.kind === "reviewers" ? (
      <ReviewersField
        key={rejected}
        field={field}
        value={value}
        config={{ ...automation.defaults, ...entry.effectiveConfig }}
        onChange={(change) => changeReviewer(field, change)}
      />
    ) : (
      <FieldControl
        key={rejected}
        field={field}
        value={value}
        projectId={projectId}
        onSave={save}
        label={field.label}
      />
    );
  const control =
    companions.length === 0 ? (
      own
    ) : (
      <div className="flex min-w-0 items-center gap-2 @min-[32rem]/settings-row:justify-end">
        {companions.map((companion) => (
          <FieldControl
            key={`${companion.key}:${rejected}`}
            field={companion}
            value={
              companion.key in entry.effectiveConfig
                ? entry.effectiveConfig[companion.key]
                : automation.defaults[companion.key]
            }
            projectId={projectId}
            label={companion.label}
            onSave={(next) => {
              const kept = next === undefined || atDefault(companion, next) ? undefined : next;
              if (kept === undefined && !(companion.key in entry.config)) return next !== undefined;
              onConfig((current) => withConfigValue(current, companion.key, kept));
              return true;
            }}
          />
        ))}
        {own}
      </div>
    );
  // A multiline field and the reviewers table sit under the title, full width.
  const multiline = (field.kind === "text" && field.multiline) || field.kind === "reviewers";
  return (
    <SettingsRow
      title={field.label}
      description={description ?? field.help}
      info={info ?? field.info}
      status={status}
      className={className}
      resetAction={
        changed || companionSet || alwaysReset ? (
          <SettingResetButton
            label={field.label}
            to={defaults ? fieldValueText(field, defaults.value) : projectId ? "the value for all projects" : "default"}
            onClick={reset}
          />
        ) : undefined
      }
      control={multiline ? undefined : control}
    >
      {multiline ? <div className="mt-3">{control}</div> : null}
      {children}
    </SettingsRow>
  );
}

function FieldControl({
  field,
  value,
  projectId,
  onSave,
  label,
}: {
  field: SailField;
  value: unknown;
  projectId: string | null;
  /** Returns false when nothing was saved, so a text control can put the shown value back. */
  onSave: (next: unknown) => boolean;
  label: string;
}) {
  switch (field.kind) {
    case "boolean":
      return <Switch aria-label={label} checked={value === true} onCheckedChange={(checked) => onSave(checked)} />;
    case "number":
      return <NumberField key={fieldText(value)} field={field} value={value} onSave={onSave} />;
    case "text":
      if (field.multiline) {
        return (
          <Textarea
            key={fieldText(value)}
            aria-label={label}
            size="sm"
            placeholder={field.placeholder}
            defaultValue={fieldText(value)}
            onBlur={(event) => {
              const input = event.currentTarget;
              const next = input.value.trim();
              if (next === fieldText(value)) return;
              if (!onSave(next === "" ? undefined : next)) input.value = fieldText(value);
            }}
          />
        );
      }
      return (
        <Input
          key={fieldText(value)}
          aria-label={label}
          size="sm"
          className={SETTINGS_TEXT_WIDTH}
          placeholder={field.placeholder}
          defaultValue={fieldText(value)}
          onBlur={(event) => {
            const input = event.currentTarget;
            const next = input.value.trim();
            if (next === fieldText(value)) return;
            if (!onSave(next === "" ? undefined : next)) input.value = fieldText(value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
      );
    case "select":
      return (
        <Select
          items={field.options}
          value={typeof value === "string" ? value : null}
          onValueChange={(next) => {
            if (next !== null) onSave(next);
          }}
        >
          <SelectTrigger size="sm" className={SETTINGS_TEXT_WIDTH} aria-label={label}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {field.options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      );
    case "time":
      return (
        <TimeInput
          label={label}
          // Anything that isn't HH:MM shows blank, which a time input accepts.
          value={typeof value === "string" && isClockTime(value) ? value : ""}
          onSave={onSave}
        />
      );
    case "model":
      return <ModelField field={field} value={value} label={label} onSave={onSave} />;
    case "reviewers":
      // Drawn by AutomationField, which has the rest of the config the table reads.
      return null;
    case "skill":
      return (
        <SkillField
          projectId={projectId}
          value={value}
          label={label}
          builtinLabel={field.builtinLabel}
          onSave={onSave}
        />
      );
  }
}

/**
 * Which model the automation's runs start on: inherit (the board's model for the operation, then the task's), a tier,
 * a custom model, or a provider's model, in the shared picker that greys out providers the operation can't run on.
 */
function ModelField({
  field,
  value,
  label,
  onSave,
}: {
  field: Extract<SailField, { kind: "model" }>;
  value: unknown;
  label: string;
  onSave: (next: unknown) => boolean;
}) {
  const settings = useSettings().data;
  if (!settings) return null;
  const op = field.operation ?? "customTask";
  return (
    <ModelChoicePicker
      op={op}
      needs={field.needs}
      value={parseModelChoice(value)}
      inherit={{ label: "Inherit", detail: inheritDetail(op, { needs: field.needs }, settings) }}
      ariaLabel={label}
      size="sm"
      className={SETTINGS_PICKER_WIDTH}
      onChange={(next) => onSave(next ?? INHERIT)}
    />
  );
}

/** How long the arrows wait after the last step before saving, so a run of clicks saves once. */
const STEP_SAVE_DELAY_MS = 500;

/**
 * A number saved on blur or Enter. Empty clears the key, so it inherits again; a value out of range is put back. The
 * arrows beside it (and the arrow keys) step it within range and save once the stepping stops.
 */
function NumberField({
  field,
  value,
  onSave,
}: {
  field: Extract<SailField, { kind: "number" }>;
  value: unknown;
  onSave: (next: unknown) => boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // What the input shows, so the arrows can grey out at the range's ends.
  const [shown, setShown] = useState(fieldText(value));
  const commit = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const el = input.current;
    if (!el) return;
    const next = parseNumberField(el.value, field);
    if (next === null) {
      el.value = fieldText(value);
      setShown(el.value);
      toastManager.add({
        type: "warning",
        title: `${field.label} not saved`,
        description: rangeHint(field),
      });
    } else if (next !== (typeof value === "number" ? value : undefined) && !onSave(next)) {
      el.value = fieldText(value);
      setShown(el.value);
    }
  };
  // A step still waiting when the field goes (the page changes) is saved, not dropped.
  const commitRef = useRef(commit);
  useEffect(() => {
    commitRef.current = commit;
  });
  useEffect(
    () => () => {
      if (timer.current) commitRef.current();
    },
    [],
  );
  const step = (direction: 1 | -1) => {
    const el = input.current;
    if (!el) return;
    const next = stepNumberField(el.value, value, field, direction);
    if (next === null) return;
    el.value = String(next);
    setShown(el.value);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(commit, STEP_SAVE_DELAY_MS);
  };
  return (
    <UnitInput
      ref={input}
      aria-label={field.label}
      unit={field.unit}
      defaultValue={fieldText(value)}
      stepper={{
        label: field.label,
        canUp: stepNumberField(shown, value, field, 1) !== null,
        canDown: stepNumberField(shown, value, field, -1) !== null,
        onStep: step,
      }}
      onChange={(event) => setShown(event.currentTarget.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
        else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          event.preventDefault();
          step(event.key === "ArrowUp" ? 1 : -1);
        }
      }}
    />
  );
}

function rangeHint(field: Extract<SailField, { kind: "number" }>): string {
  if (field.min !== undefined && field.max !== undefined) return `Enter a number from ${field.min} to ${field.max}.`;
  if (field.min !== undefined) return `Enter a number of at least ${field.min}.`;
  if (field.max !== undefined) return `Enter a number of at most ${field.max}.`;
  return "Enter a number.";
}

/** The review skill picker's discovery (built-in, user and project skills), for an automation's skill field. */
function SkillField({
  projectId,
  value,
  label,
  builtinLabel,
  onSave,
}: {
  projectId: string | null;
  value: unknown;
  label: string;
  builtinLabel: string | undefined;
  onSave: (next: unknown) => boolean;
}) {
  const discovered = useSkills(projectId).data ?? [];
  // The board's skill can't come from one project's folder, as with the review skill.
  const skills = projectId ? discovered : discovered.filter((s) => s.source === "global");
  const parsed = ReviewSkillRef.safeParse(value);
  const current = parsed.success ? parsed.data : { source: "builtin" as const };
  return (
    <ReviewSkillSelect
      ariaLabel={label}
      className={SETTINGS_TEXT_WIDTH}
      options={skillOptions(skills, current, builtinLabel ? { builtinLabel } : {})}
      value={current}
      onChange={(skill) => {
        if (skill) onSave(skill);
      }}
    />
  );
}
