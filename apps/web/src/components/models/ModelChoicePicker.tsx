import {
  AGENT_HARNESSES,
  CliEffort,
  INHERIT,
  MODEL_TIERS,
  type AgentHarness,
  type AgentModels,
  type ModelChoice,
  type OperationId,
  type OperationNeed,
  type OperationSettings,
  type UserMcp,
} from "@repo/contracts";
import { effortLabel } from "~/components/handoff/cliEffort.logic";
import { useAgentModels, useOperationSettings } from "~/state/queries";
import {
  choiceEffortColumn,
  choiceForPick,
  choicePickerModel,
  findScanned,
  modelLevels,
  parsePickKey,
  typedRows,
  type PickedChoice,
} from "./choicePicker.logic";
import type { ReactNode } from "react";
import { EffortColumn } from "./EffortColumn";
import { ModelPicker, type DrillIn } from "./ModelPicker";
import type { EffortGroup, PickerIcon } from "./modelPicker.logic";

/** Asks the CLIs for their models only once one is added: the scan starts the CLI. */
const hasHarness = (settings: OperationSettings | undefined) =>
  !!settings?.providers.some((p) => p.id !== "t3-code" && p.enabled);

/** `build` run on the first call only, then its result. */
function lazy<T>(build: () => T): () => T {
  let built: { value: T } | null = null;
  return () => (built ??= { value: build() }).value;
}

/**
 * The shared picker for a ModelChoice: inherit, a tier, a custom model, or one provider's model with its effort.
 * Providers that can't run `op` are greyed out with the reason. `inherit` and `unset` name their rows and what each
 * comes down to (inheritDetail); a row left out isn't offered. `onChange` gets null for the unset row.
 */
export function ModelChoicePicker({
  value,
  onChange,
  op,
  needs,
  mcpProvider = null,
  userMcp,
  inherit,
  unset = null,
  lockedProvider = null,
  ariaLabel,
  size,
  className,
  disabled,
  variant,
  leading,
  extraGroups,
  drillIn,
  display,
  suffix,
}: {
  value: ModelChoice | null;
  onChange: (next: ModelChoice | null) => void;
  op: OperationId;
  needs?: readonly OperationNeed[];
  /** The provider picked for the run's own MCP servers (an automation's). */
  mcpProvider?: AgentHarness | null;
  /** The servers its tools name and which provider has them, with none picked. */
  userMcp?: UserMcp | undefined;
  inherit: { label: string; detail: string | null } | null;
  unset?: { label: string; detail: string | null } | null;
  lockedProvider?: AgentHarness | null;
  ariaLabel: string;
  size?: "sm" | "xs";
  className?: string;
  disabled?: boolean;
  variant?: "control" | "row";
  leading?: ReactNode;
  /** More groups under a provider's model's effort (where a task's run happens), and what picking in them does. */
  extraGroups?: { groups: EffortGroup[]; onPick: (group: string, id: string | null) => void };
  drillIn?: DrillIn;
  /** What the trigger shows instead of `value`'s own (a pick the drill-in made), with what follows the name. */
  display?: { label: string; icon: PickerIcon; suffix: string | null } | null;
  /** After the effort in the trigger, such as where the run happens. */
  suffix?: string | null;
}) {
  const settings = useOperationSettings(op);
  const scanned = useAgentModels(hasHarness(settings));
  if (!settings) return null;
  const input = {
    settings,
    scanned: scanned.data,
    value,
    op,
    needs,
    mcpProvider,
    userMcp,
    choices: true,
    inherit,
    unset,
    lockedProvider,
  };
  // Built only while the popup is open (ModelPicker calls it then), and once per render.
  const model = lazy(() => choicePickerModel(input));
  const explicit = value && value !== INHERIT && "provider" in value ? value : null;
  const trigger = display ?? {
    ...choiceTrigger(value, settings, scanned.data, (value ? (inherit ?? unset) : (unset ?? inherit))?.label ?? null),
    suffix: suffix ?? null,
  };
  const effortSuffix = explicit?.effort ? effortLabel(explicit.effort) : null;
  return (
    <ModelPicker
      model={model}
      typedRows={(query, tab) => typedRows(model(), query, tab)}
      loading={scanned.isFetching}
      ariaLabel={ariaLabel}
      size={size}
      className={className}
      disabled={disabled}
      triggerLabel={trigger.label}
      triggerIcon={trigger.icon}
      triggerSuffix={display ? display.suffix : [effortSuffix, trigger.suffix].filter(Boolean).join(" · ") || null}
      variant={variant}
      leading={leading}
      {...(drillIn ? { drillIn } : {})}
      onPick={(row) => {
        const picked = parsePickKey(row.key);
        if (picked) onChange(choiceForPick(picked, value, scanned.data));
      }}
      renderEffortColumn={() => {
        const column = choiceEffortColumn(
          parsePickKey(model().selectedKey ?? ""),
          explicit?.effort ?? null,
          scanned.data,
          explicit ? (findScanned(scanned.data, explicit.provider, explicit.model)?.label ?? explicit.model) : "",
        );
        // The extra groups belong to a provider's model: a tier or inherit keeps the automation's way of running.
        const extra = explicit && extraGroups ? extraGroups.groups : [];
        return (
          <EffortColumn
            column={{ ...column, groups: [...column.groups, ...extra] }}
            onPick={(group, id) => {
              if (extra.some((g) => g.id === group)) {
                extraGroups?.onPick(group, id);
                return;
              }
              if (!explicit) return;
              const level = CliEffort.safeParse(id);
              const { effort: _old, ...rest } = explicit;
              onChange(level.success ? { ...rest, effort: level.data } : rest);
            }}
            onToggle={() => {}}
          />
        );
      }}
    />
  );
}

/** What the trigger shows for a saved choice. */
function choiceTrigger(
  value: ModelChoice | null,
  settings: OperationSettings,
  scanned: AgentModels | undefined,
  inheritLabel: string | null,
): { label: string | null; icon: PickerIcon | null } {
  if (!value || value === INHERIT) return { label: inheritLabel, icon: inheritLabel ? { kind: "inherit" } : null };
  if ("tier" in value) {
    return { label: `${MODEL_TIERS.find((t) => t.value === value.tier)!.label} tier`, icon: { kind: "tier" } };
  }
  if ("profile" in value) {
    const profile = settings.modelProfiles.find((p) => p.id === value.profile);
    return { label: profile?.name ?? `${value.profile} (deleted)`, icon: { kind: "custom" } };
  }
  const label = findScanned(scanned, value.provider, value.model)?.label ?? value.model;
  return { label, icon: { kind: "harness", harness: value.provider } };
}

/**
 * One CLI's model and effort (a tier's cell, the launch dialogs): that CLI's models, a typed one, or its default
 * under `defaultLabel` when given. `onModel` gets the levels the new model takes, so a caller can drop an effort it
 * doesn't.
 */
export function CliModelPicker({
  harness,
  model,
  effort,
  defaultLabel,
  ariaLabel,
  size,
  className,
  onModel,
  onEffort,
}: {
  harness: AgentHarness;
  /** The saved model; null or "" for none. */
  model: string | null;
  effort: CliEffort | null;
  defaultLabel?: string;
  ariaLabel: string;
  size?: "sm" | "xs";
  className?: string;
  onModel: (model: string | null, levels: readonly CliEffort[]) => void;
  onEffort: (effort: CliEffort | null) => void;
}) {
  const settings = useOperationSettings(null);
  const scanned = useAgentModels(true);
  if (!settings) return null;
  const saved = model?.trim() || null;
  const value: ModelChoice | null = saved ? { provider: harness, model: saved } : null;
  const picker = lazy(() =>
    choicePickerModel({
      settings,
      scanned: scanned.data,
      value,
      op: null,
      choices: false,
      inherit: null,
      lockedProvider: harness,
      defaultLabel: defaultLabel ?? null,
    }),
  );
  const pick: PickedChoice = { kind: "model", provider: harness, model: saved };
  const name = saved ? (findScanned(scanned.data, harness, saved)?.label ?? saved) : null;
  return (
    <ModelPicker
      model={picker}
      typedRows={(query, tab) => typedRows(picker(), query, tab)}
      loading={scanned.isFetching}
      emptyLabel={`No models listed. Type one to use it with ${AGENT_HARNESSES[harness].label}.`}
      ariaLabel={ariaLabel}
      size={size}
      className={className}
      triggerLabel={name ?? defaultLabel ?? null}
      triggerIcon={{ kind: "harness", harness }}
      triggerSuffix={saved && effort ? effortLabel(effort) : null}
      onPick={(row) => {
        const picked = parsePickKey(row.key);
        if (picked?.kind !== "model" || picked.model === saved) return;
        onModel(picked.model, modelLevels(scanned.data, harness, picked.model));
      }}
      renderEffortColumn={() => (
        <EffortColumn
          column={choiceEffortColumn(pick, effort, scanned.data, name ?? "")}
          onPick={(_group, id) => {
            const level = CliEffort.safeParse(id);
            onEffort(level.success ? level.data : null);
          }}
          onToggle={() => {}}
        />
      )}
    />
  );
}
