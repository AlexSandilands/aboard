import {
  RUNNER_CHOICES,
  offeredRunner,
  T3_RUNTIME_MODES,
  type SailAgentDefaults,
  type SailEngineSettings,
  type UpdateSailEngineInput,
} from "@repo/contracts";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { toastManager } from "~/components/ui/toast";
import {
  SETTINGS_TEXT_WIDTH,
  SettingsLink,
  SettingsNote,
  SettingsRow,
  SettingsSection,
  UnitInput,
} from "~/components/settings/shell/settingsLayout";
import { useUpdateSailEngine } from "~/state/mutations";
import { useSailOverview } from "~/state/queries";
import { parseLimit } from "./sail.logic";

// The row's description says what Auto means, so the select uses the short names.
const RUNNER_OPTIONS = RUNNER_CHOICES.map(({ value, short }) => ({ value, label: short }));

const T3_ACCESS_OPTIONS: ReadonlyArray<{ value: SailAgentDefaults["t3Access"]; label: string }> = [
  { value: "default", label: "T3 Code's default" },
  ...T3_RUNTIME_MODES.map((m) => ({ value: m.value, label: m.label })),
];

/** Settings → Agent controls: the engine's limits. */
export function SailLimits() {
  const overview = useSailOverview();
  if (!overview.data) {
    return (
      <SettingsSection title="Agent controls">
        <SettingsNote>{overview.error ? overview.error.message : "Loading Sail..."}</SettingsNote>
      </SettingsSection>
    );
  }
  return <EngineSections engine={overview.data.engine} />;
}

/** The engine's settings in two cards: how many agents run at once, and the defaults for their runs. */
function EngineSections({ engine }: { engine: SailEngineSettings }) {
  const update = useUpdateSailEngine();
  const save = (input: UpdateSailEngineInput) => update.mutate(input);
  return (
    <>
      <LimitsSection engine={engine} />
      <SettingsSection
        id="sail.limits.agent-defaults"
        title="Defaults for agent runs"
        headerAction={
          <span className="text-xs text-muted-foreground">
            Models: <SettingsLink to="agents.operations">Models → Operations</SettingsLink>
          </span>
        }
      >
        <SettingsRow
          id="sail.limits.runner"
          title="Where agents run"
          description="Where its runs start."
          info="Auto: a T3 Code thread when T3 Code is connected, else a headless CLI in a worktree. Some runs are always headless, whatever this says: Review PRs, runs with no task (Improve automations, scheduled automations) and custom automations that give their agent extra tools."
          control={
            <OptionSelect
              label="Where agents run"
              options={RUNNER_OPTIONS}
              value={offeredRunner(engine.agentDefaults.runner)}
              onSave={(runner) => save({ agentDefaults: { runner } })}
            />
          }
        />
        <SettingsRow
          id="sail.limits.timeout"
          title="Timeout per headless run"
          description="Stops a run after this long."
          control={
            <LimitInput
              label="Timeout per headless run"
              value={engine.agentDefaults.timeoutMinutes}
              min={1}
              max={1440}
              unit="minutes"
              onSave={(timeoutMinutes) => save({ agentDefaults: { timeoutMinutes } })}
            />
          }
        />
        <SettingsRow
          id="sail.limits.t3-access"
          title="T3 Code access"
          description="Never more than T3 Code's own default."
          info="The most access a T3 Code thread that Sail starts gets."
          control={
            <OptionSelect
              label="T3 Code access"
              options={T3_ACCESS_OPTIONS}
              value={engine.agentDefaults.t3Access}
              onSave={(t3Access) => save({ agentDefaults: { t3Access } })}
            />
          }
        />
        <SettingsNote>Each automation can override these under its Advanced settings.</SettingsNote>
      </SettingsSection>
    </>
  );
}

/**
 * How many agents Sail runs at once for this board. A machine's own limit is on its Fleet row, the one place it is
 * edited (fleet.md#sail-on-the-machine). Each machine counts only its own runs.
 */
function LimitsSection({ engine }: { engine: SailEngineSettings }) {
  const update = useUpdateSailEngine();
  return (
    <SettingsSection
      id="sail.limits.concurrency"
      title="Limits"
      headerAction={
        <span className="text-xs text-muted-foreground">
          A machine&apos;s own: <SettingsLink to="server.fleet">Cortex</SettingsLink>
        </span>
      }
    >
      <SettingsRow
        id="sail.limits.max-concurrent"
        title="Agent runs at once"
        description="How many of Sail's agent runs can be open at once."
        info="Counts runs Sail has open. A T3 thread Sail started counts only against Start planned, while it is working; threads you start yourself never count."
        control={
          <LimitInput
            label="Agent runs at once"
            value={engine.maxConcurrent}
            min={1}
            max={10}
            onSave={(maxConcurrent) => update.mutate({ maxConcurrent })}
          />
        }
      />
    </SettingsSection>
  );
}

/**
 * A whole number saved on blur or Enter. An empty one or one out of range is put back, with a note. Remounts when the
 * saved value changes, to show what the server kept.
 */
function LimitInput({
  label,
  value,
  min,
  max,
  unit,
  onSave,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  unit?: string;
  onSave: (next: number) => void;
}) {
  const shown = String(value);
  return (
    <UnitInput
      key={shown}
      aria-label={label}
      unit={unit}
      defaultValue={shown}
      onBlur={(event) => {
        const input = event.currentTarget;
        const next = parseLimit(input.value, { min, max });
        if (next === undefined) {
          input.value = shown;
          toastManager.add({
            type: "warning",
            title: `${label} not saved`,
            description: `Enter a whole number from ${min} to ${max}.`,
          });
        } else if (next !== value) onSave(next);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}

/** A select of fixed options, saved when one is picked. */
function OptionSelect<V extends string>({
  label,
  options,
  value,
  onSave,
}: {
  label: string;
  options: ReadonlyArray<{ value: V; label: string }>;
  value: V;
  onSave: (next: V) => void;
}) {
  return (
    <Select
      items={options}
      value={value}
      onValueChange={(next) => {
        if (next !== null && next !== value) onSave(next);
      }}
    >
      <SelectTrigger size="sm" className={SETTINGS_TEXT_WIDTH} aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
