import {
  offeredRunner,
  RUNNER_CHOICES,
  T3_RUNTIME_MODES,
  type SailAgentDefaults,
  type SailEngineSettings,
  type SailMachine,
} from "@repo/contracts";
import { BlurInput } from "~/components/settings/shell/BlurInput";
import {
  FoldedSettingsSection,
  SETTINGS_TEXT_WIDTH,
  SettingsLink,
  SettingsNote,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/shell/settingsLayout";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { useUpdateSailEngine } from "~/state/mutations";
import { useSailOverview } from "~/state/queries";
import { useSailMachines } from "~/state/sailFleet";
import { ownNumberText } from "./fleet.logic";
import { parseLimit } from "./sail.logic";

// The row's description says what Auto means, so the select uses the short names.
const RUNNER_OPTIONS = RUNNER_CHOICES.map(({ value, short }) => ({ value, label: short }));

const T3_ACCESS_OPTIONS: ReadonlyArray<{ value: SailAgentDefaults["t3Access"]; label: string }> = [
  { value: "default", label: "T3 Code's default" },
  ...T3_RUNTIME_MODES.map((m) => ({ value: m.value, label: m.label })),
];

const FOLDED = ["sail.limits.timeout", "sail.limits.t3-access"] as const;

/** Settings → Agent controls: how many agents run at once, where, and what few people change folded away. */
export function SailLimits() {
  const overview = useSailOverview();
  const update = useUpdateSailEngine();
  const engine = overview.data?.engine;
  if (!engine) {
    return (
      <SettingsSection title="Agent controls">
        <SettingsNote>{overview.error ? overview.error.message : "Loading Sail..."}</SettingsNote>
      </SettingsSection>
    );
  }
  return (
    <>
      <SettingsSection title="Agent controls">
        <AgentsAtOnce engine={engine} />
        <SettingsRow
          id="sail.limits.runner"
          title="Where agents run"
          description="Auto uses a T3 Code thread when T3 Code is connected, and a background run when it isn't."
          info="Some runs are always in the background: Review PRs, runs with no task, runs whose model is a provider's, and your own automations that give their agent extra tools. An automation can set its own under Advanced."
          control={
            <OptionSelect
              label="Where agents run"
              options={RUNNER_OPTIONS}
              value={offeredRunner(engine.agentDefaults.runner)}
              onSave={(runner) => update.mutate({ agentDefaults: { runner } })}
            />
          }
        />
      </SettingsSection>
      <FoldedSettingsSection
        id="sail.limits.advanced"
        title="Advanced"
        summary="Time limit, T3 Code access"
        holds={FOLDED}
      >
        <SettingsRow
          id="sail.limits.timeout"
          title="Time limit"
          description="A background run is stopped after this many minutes."
          control={
            <CountInput
              label="Time limit in minutes"
              value={engine.agentDefaults.timeoutMinutes}
              max={1440}
              onSave={(timeoutMinutes) => update.mutateAsync({ agentDefaults: { timeoutMinutes } })}
            />
          }
        />
        <SettingsRow
          id="sail.limits.t3-access"
          title="T3 Code access"
          description="The most a T3 Code thread that Sail starts may do. Never more than T3 Code's own default."
          control={
            <OptionSelect
              label="T3 Code access"
              options={T3_ACCESS_OPTIONS}
              value={engine.agentDefaults.t3Access}
              onSave={(t3Access) => update.mutate({ agentDefaults: { t3Access } })}
            />
          }
        />
      </FoldedSettingsSection>
    </>
  );
}

const NO_MACHINES: SailMachine[] = [];

/**
 * One number for every machine. One that has its own (fleet.md#sail-on-the-machine) is named here and changed there.
 * `brief`: the setup guide's, with no line under it.
 */
export function AgentsAtOnce({ engine, brief = false }: { engine: SailEngineSettings; brief?: boolean }) {
  const update = useUpdateSailEngine();
  const machines = useSailMachines().data ?? NO_MACHINES;
  const several = machines.length > 1;
  const own = ownNumberText(machines);
  return (
    <SettingsRow
      id="sail.limits.max-concurrent"
      title={several ? "Agents at once on each machine" : "Agents at once"}
      description={brief ? undefined : "How many Sail may have going together. Agents you start yourself don't count."}
      status={
        own ? (
          <span>
            {own}. Change it under <SettingsLink to="server.fleet">Cortex</SettingsLink>.
          </span>
        ) : null
      }
      control={
        <CountInput
          label="Agents at once"
          value={engine.maxConcurrent}
          max={10}
          onSave={(maxConcurrent) => update.mutateAsync({ maxConcurrent })}
        />
      }
    />
  );
}

/** A whole number from 1, saved when the field is left. Anything else is put back. */
function CountInput({
  label,
  value,
  max,
  onSave,
}: {
  label: string;
  value: number;
  max: number;
  onSave: (next: number) => Promise<unknown>;
}) {
  return (
    <BlurInput
      key={value}
      aria-label={label}
      size="sm"
      type="number"
      min={1}
      max={max}
      inputMode="numeric"
      className="@min-[32rem]/settings-row:w-24"
      value={String(value)}
      onSave={(text) => {
        const next = parseLimit(text, { min: 1, max });
        if (next === undefined || next === value) return false;
        return onSave(next);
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
