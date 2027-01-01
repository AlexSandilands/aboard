// Pure helpers for Settings → Models and the other pages about agents: the Models list (tiers, then custom models), which of its items a settings
// target names, the line under each, and what the T3 Code row shows while its models can't be picked.
import {
  AgentHarness,
  configuredReviewers,
  customAutomationKey,
  isBoardOperation,
  MODEL_TIERS,
  ModelChoice,
  ModelTier,
  OPERATIONS,
  resolveOperationChoice,
  SAIL_IMPROVE_TITLE,
  type AppSettings,
  type CustomAutomation,
  type ModelProfile,
  type ModelTierSetting,
  type OperationId,
  type Project,
  type SailAutomation,
  type SailConfig,
  type SailScopeEntry,
} from "@repo/contracts";
import { operationTarget } from "~/components/models/operations.logic";
import { FAVORITES_TAB, type PickerModel, type PickerRow } from "~/components/models/modelPicker.logic";
import type { TierProvider } from "../modelTiers.logic";
import type { SettingsTarget } from "~/components/settings/shell/settingsIndex.logic";

/** One item of the Models list: a tier, or a custom model by id. */
export type ModelItem = { kind: "tier"; tier: ModelTier } | { kind: "custom"; id: string };

export const sameModelItem = (a: ModelItem, b: ModelItem): boolean =>
  a.kind === "tier" ? b.kind === "tier" && a.tier === b.tier : b.kind === "custom" && a.id === b.id;

/** The item a settings target (a link, a search result) names, or null when it names none. */
export function modelItemOfTarget(target: string | null | undefined): ModelItem | null {
  const [group, page, list, ...rest] = (target ?? "").split(".");
  if (group !== "agents" || page !== "models" || rest.length === 0) return null;
  const id = rest.join(".");
  if (list === "tiers") {
    const tier = ModelTier.safeParse(id);
    return tier.success ? { kind: "tier", tier: tier.data } : null;
  }
  return list === "custom" ? { kind: "custom", id } : null;
}

/**
 * The item the detail pane shows: the one picked when it is still there (a custom model can be deleted under it),
 * else the first tier.
 */
export function selectedModelItem(picked: ModelItem | null, profiles: readonly Pick<ModelProfile, "id">[]): ModelItem {
  if (picked?.kind === "tier") return picked;
  if (picked?.kind === "custom" && profiles.some((p) => p.id === picked.id)) return picked;
  return { kind: "tier", tier: MODEL_TIERS[0]!.value };
}

/**
 * The line under an item in the list: the description the user gave it, else the models set on the shown providers
 * (T3 Code's label, a CLI's `--model`), else that every provider runs its default.
 */
export function modelSummary(setting: ModelTierSetting, providers: readonly TierProvider[]): string {
  const description = setting.description?.trim();
  if (description) return description;
  const models = providers
    .map((provider) => (provider === "t3" ? setting.t3?.label : setting.cli?.[provider]?.trim()))
    .filter((model): model is string => !!model);
  return models.length ? models.join(" · ") : "Provider defaults";
}

/** What "Used by" calls each kind of run, in its order; one left out never runs on a tier by itself. */
const USED_BY_NAMES: Partial<Record<OperationId, string>> = {
  boardReviewer: "Backup reviewer",
  prReview: "PR reviews",
  orchestrate: "Orchestrate",
  improve: SAIL_IMPROVE_TITLE,
  customDetached: "Your scheduled automations",
  issueImport: "Issue import",
  ask: "Ask",
  projectChecklist: "Project checklists",
  reviewer: "Reviewer",
  taskRun: "Task runs",
  prFix: "PR fixes",
};

/** Where in Settings what has no model of its own to pick is switched on. */
const USED_BY_PAGES: Partial<Record<OperationId, SettingsTarget>> = {
  customDetached: "sail.automations",
  projectChecklist: "projects",
};

/** Something that runs on a tier, and where in Settings that is picked; null for what has no setting. */
export interface TierUse {
  key: string;
  name: string;
  to: SettingsTarget | null;
  /** The project it is a setting of. */
  project?: string;
}

/** What "Used by" goes by. The Sail parts are empty until they are read. */
export interface TierUseSources {
  settings: Pick<AppSettings, "modelTiers" | "modelProfiles" | "operationModels" | "customHandoffs">;
  projects: readonly Pick<Project, "id" | "title" | "reviewModel">[];
  automations: readonly Pick<SailAutomation, "key" | "title" | "fields">[];
  /** What each automation runs with for every project (`project` null), then in each project. */
  scopes: ReadonlyArray<{
    project: string | null;
    entries: readonly Pick<SailScopeEntry, "automation" | "effectiveConfig">[];
  }>;
  /** The user's own automations, whose action can name a model too. */
  custom: readonly Pick<CustomAutomation, "id" | "action">[];
}

/** The operation an automation's runs are, from its Model field; null for one that runs no agent. */
const operationOf = (automation: Pick<SailAutomation, "fields">): OperationId | null =>
  automation.fields.flatMap((f) => (f.kind === "model" && f.operation ? [f.operation] : []))[0] ?? null;

/** The models an automation names in a scope: its reviewers' for one that has them, else its Model setting's. */
const namedModels = (automation: Pick<SailAutomation, "fields">, config: SailConfig): Array<ModelChoice | null> =>
  automation.fields.some((f) => f.kind === "reviewers")
    ? configuredReviewers(config).map((r) => r.model)
    : [ModelChoice.safeParse(config.modelChoice).data ?? null];

/**
 * What runs on a tier besides the tasks suggested for it: the kinds of run set to it, the automations and projects that
 * pick it themselves, then the user's hand-offs. A kind of run that only automations start isn't listed once each of
 * them picks a model of its own.
 */
export function usedByTier(tier: ModelTier, from: TierUseSources): TierUse[] {
  const { settings, projects, automations, scopes, custom } = from;
  const isThis = (choice: ModelChoice) => typeof choice === "object" && "tier" in choice && choice.tier === tier;
  const actionModel = (key: string) => {
    const action = custom.find((c) => customAutomationKey(c.id) === key)?.action;
    return action?.kind === "agent" ? action.model : undefined;
  };
  /** The operations a known automation runs, and of those the ones some automation leaves to the board's choice. */
  const known = new Set<OperationId>();
  const followed = new Set<OperationId>();
  const own: TierUse[] = [];
  for (const automation of automations) {
    const op = operationOf(automation);
    if (!op) continue;
    let everywhere = false;
    for (const { project, entries } of scopes) {
      const entry = entries.find((e) => e.automation === automation.key);
      if (!entry) continue;
      known.add(op);
      const resolved = namedModels(automation, entry.effectiveConfig).map((choice) =>
        resolveOperationChoice(op, { automation: [choice, actionModel(automation.key)] }, settings),
      );
      if (resolved.some((r) => r.source !== "automation")) followed.add(op);
      const here = resolved.some((r) => r.source === "automation" && r.profile?.tier === tier);
      if (project === null) everywhere = here;
      // A project's is said only where it isn't what every project has.
      if (!here || (project !== null && everywhere)) continue;
      const title = projects.find((p) => p.id === project)?.title;
      own.push({
        key: `${automation.key}|${project ?? ""}`,
        name: title ? `${automation.title} in ${title}` : automation.title,
        to: `sail.automations.${automation.key}`,
      });
    }
  }
  const runs = (Object.keys(USED_BY_NAMES) as OperationId[]).flatMap((op): TierUse[] => {
    // The user may have no automation of their own that follows it, or none at all.
    if (op === "customDetached" ? !followed.has(op) : known.has(op) && !followed.has(op)) return [];
    const picked = isBoardOperation(op) ? settings.operationModels[op] : undefined;
    if (!isThis(picked ?? OPERATIONS[op].default)) return [];
    const to = isBoardOperation(op) ? operationTarget(op) : (USED_BY_PAGES[op] ?? null);
    return [{ key: op, name: USED_BY_NAMES[op]!, to }];
  });
  const reviewers = projects
    .filter((p) => p.reviewModel && isThis(p.reviewModel))
    .map((p): TierUse => ({
      key: `reviewer|${p.id}`,
      name: `Reviewers in ${p.title}`,
      to: "project.overrides.reviewer",
      project: p.id,
    }));
  const handoffs = settings.customHandoffs
    .filter((handoff) => isThis(handoff.model))
    .map((handoff): TierUse => ({
      key: handoff.id,
      name: `“${handoff.name}” hand-off`,
      to: `agents.handoffs.${handoff.id}`,
    }));
  return [...runs, ...own, ...reviewers, ...handoffs];
}

/**
 * The CLI providers a tier can prefer for headless runs, among those shown. With one or none there is nothing to
 * choose, and the row is left out.
 */
export function preferredChoices(providers: readonly TierProvider[]): AgentHarness[] {
  return providers.filter((provider): provider is AgentHarness => AgentHarness.safeParse(provider).success);
}

const T3_DEFAULT_PREFIX = "t3default:";
export const isT3DefaultKey = (key: string): boolean => key.startsWith(T3_DEFAULT_PREFIX);

/**
 * The T3 picker's model with a "default" row first in each provider's tab, as the CLI pickers have: picking it
 * clears the tier's T3 model, so a thread starts on whatever T3 Code is set to. With nothing saved, the first
 * provider's default row is the selected one; with a saved model the catalog lacks (`saved`), none is.
 */
export function withT3DefaultRows(model: PickerModel, label: string, saved = false): PickerModel {
  const providerTabs = model.tabs.filter((tab) => tab.id !== FAVORITES_TAB);
  const defaults = providerTabs.map((tab): PickerRow => ({
    key: `${T3_DEFAULT_PREFIX}${tab.id}`,
    tab: tab.id,
    icon: { kind: "t3code" },
    name: label,
    value: "",
    detail: "Whatever T3 Code is set to use",
    badge: null,
    isLegacy: false,
    favorite: false,
    disabledReason: null,
    closes: true,
  }));
  const rows = providerTabs.flatMap((tab) => [
    ...defaults.filter((row) => row.tab === tab.id),
    ...model.rows.filter((row) => row.tab === tab.id),
  ]);
  // A saved model T3 Code no longer lists selects nothing: marking the default would say the tier runs it.
  const fallback = saved ? null : (defaults[0]?.key ?? null);
  return { tabs: model.tabs, rows, selectedKey: model.selectedKey ?? fallback };
}

/**
 * What the T3 Code row's control says while its models can't be picked: the catalog's error, else the model saved
 * before, else that it is loading or that T3 Code isn't connected.
 */
export function t3PlaceholderLabel(
  ready: boolean,
  error: string | null,
  savedLabel: string | null | undefined,
): string {
  if (ready && error) return error;
  if (savedLabel) return savedLabel;
  return ready ? "Loading models…" : "Not connected";
}
