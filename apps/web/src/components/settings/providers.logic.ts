// Pure helpers for the providers' settings that more than the Providers page uses.
import type { AgentHarness, ProviderId } from "@repo/contracts";
import {
  OFFERED_HARNESSES,
  PROVIDERS,
  providerOffered,
  type AppSettings,
  mcpServersIn,
  type UserMcp,
  HandoffTarget,
  type MachineProviders,
  type OperationSettings,
  type ProviderSetting,
  relaxedNotes,
  requestNeeds,
  resolveOperationModel,
} from "@repo/contracts";
import type { PlacedUserMcp } from "./agents/machineProviders.logic";
import type { SettingsTarget } from "~/components/settings/shell/settingsIndex.logic";

/** "2.1.30 (Claude Code)" → "v2.1.30": the number, when the CLI prints one. */
export function versionOf(raw: string): string {
  const match = /\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/.exec(raw);
  return match ? `v${match[0]}` : raw;
}

/**
 * The added providers the list shows: a stored entry for one the board doesn't offer (the Copilot CLI) is kept, so
 * its CLI path survives, but never shown.
 */
export const shownProviders = <T extends Pick<ProviderSetting, "id">>(providers: readonly T[]): T[] =>
  providers.filter((p) => providerOffered(p.id));

/** Whether a provider is on: one that is switched off stays on the list. */
export const hasProviderOn = (providers: readonly Pick<ProviderSetting, "id" | "enabled">[]): boolean =>
  shownProviders(providers).some((p) => p.enabled);

/**
 * The targets a custom hand-off's Starts picker offers: every one the board offers, plus the saved one when it is a
 * provider the board has since hidden, so the picker still shows what is saved. Each starts on the machine that has
 * the task (docs/features/agent-sessions.md#started-by-a-cloud-board).
 */
export function offeredHandoffTargets(current: HandoffTarget): HandoffTarget[] {
  return HandoffTarget.options.filter((target) => target === current || providerOffered(target));
}

/**
 * The list after adding a provider: on, with no CLI path of its own, at the end. Adding one already there is a no-op.
 */
export function withProvider(providers: readonly ProviderSetting[], id: ProviderId): ProviderSetting[] {
  if (providers.some((p) => p.id === id)) return [...providers];
  return [...providers, { id, enabled: true, cliPath: null }];
}

/** The list with one provider's entry changed. */
export function patchProvider(
  providers: readonly ProviderSetting[],
  id: ProviderId,
  patch: Partial<Omit<ProviderSetting, "id">>,
): ProviderSetting[] {
  return providers.map((p) => (p.id === id ? { ...p, ...patch } : p));
}

/**
 * What the provider's entry tells the user about the lockdowns its headless CLI keeps only in part (ADR 0022): plain
 * notes, nothing to accept or switch. Empty for a provider that keeps them all, or that runs nothing headless.
 */
export function providerNotes(id: ProviderId): string[] {
  const harness = PROVIDERS[id].harness;
  return harness ? relaxedNotes(harness) : [];
}

/** The offered harnesses the user added and switched on: what the tier and custom-model pickers offer. */
export const activeHarnesses = (settings: Pick<AppSettings, "providers"> | undefined): AgentHarness[] =>
  OFFERED_HARNESSES.filter((harness) => settings?.providers.some((p) => p.id === harness && p.enabled));

/** What the settings Ask runs on, or why it can't run, for its row in the settings search. */
export interface AskStatus {
  /** Why it can't run, or null when it can (or it isn't known yet: a miss only shows once asked). */
  unavailable: string | null;
  /** The provider's label ("Codex"), or null while settings load or when nothing can run it. */
  provider: string | null;
  /** "Codex · gpt-5.5-mini (low)", or just the provider when no model is set; null when there is none. */
  runsOn: string | null;
  /** The lockdown note the provider carries for Ask (needsNote), else null. */
  warning: string | null;
  /** Where the setup button goes, or null when nothing here sets it up. */
  setUp: { entryId: SettingsTarget; label: string } | null;
}

const OPEN_PROVIDERS = { entryId: "agents.providers", label: "Open Providers" } as const;
const OPEN_FLEET = { entryId: "server.fleet", label: "Open Cortex" } as const;

/** The machines the settings Ask can run on: connected and new enough to say what they have, in the order given. */
export function askMachines(machines: readonly MachineProviders[]): MachineProviders[] {
  return machines.filter((m) => m.state === "live" || m.state === "unanswered");
}

/**
 * The machine the settings Ask runs on, of the machines in the order Providers shows them (this computer first): the
 * one picked (`chosen`) while it can, else the first that can. Null when none can.
 */
export function askMachine(machines: readonly MachineProviders[], chosen?: string | null): MachineProviders | null {
  const can = askMachines(machines);
  return can.find((m) => m.machine.id === chosen) ?? can[0] ?? null;
}

/**
 * The id of the row with a provider's command on a machine. The first machine's is the provider's own
 * (`agents.providers.codex.cli-path`), which links and search open; every other's names its machine.
 */
export function cliPathRowId(provider: ProviderId, machineId: string, primary: boolean) {
  return primary
    ? (`agents.providers.${provider}.cli-path` as const)
    : (`agents.providers.machine-${machineId}.${provider}.cli-path` as const);
}

/** The id of a machine's row in a provider's Board access. The section's own is `agents.providers.codex.mcp`. */
export const boardAccessRowId = (provider: ProviderId, machineId: string) =>
  `agents.providers.machine-${machineId}.${provider}.mcp` as const;

/**
 * What the settings Ask runs on, or why it can't: the Ask operation's provider and model, on `machine` (askMachine),
 * since the server runs no agent itself. `machine` undefined while the machines load. `primaryId` is the machine whose
 * card comes first (orderMachines), so a missing CLI's button opens the card of the machine that lacks it.
 */
export function askStatus(
  settings: OperationSettings | undefined,
  machine: MachineProviders | null | undefined,
  primaryId?: string | null,
): AskStatus {
  const none = { provider: null, runsOn: null, warning: null, setUp: OPEN_PROVIDERS };
  // Until both load the row is shown as available: a miss only shows when the question is asked.
  if (!settings) return { unavailable: null, ...none };
  const resolved = resolveOperationModel("ask", { needs: requestNeeds("ask") }, settings);
  if (!resolved.ok) return { unavailable: resolved.reason, ...none };
  if (machine === null) {
    return { unavailable: "Ask runs on one of your machines, and none is connected.", ...none, setUp: OPEN_FLEET };
  }
  const label = PROVIDERS[resolved.provider].label;
  const model = resolved.model ? ` · ${resolved.model}${resolved.effort ? ` (${resolved.effort})` : ""}` : "";
  const runsOn = `${label}${model}${machine ? ` on ${machine.machine.name}` : ""}`;
  const available = { provider: label, runsOn, warning: resolved.warning };
  const part = machine?.report.providers;
  const cli = part?.ok ? part.value.providers.find((p) => p.id === resolved.provider)?.cli : undefined;
  if (!machine || !cli || cli.found) return { unavailable: null, ...available, setUp: OPEN_PROVIDERS };
  const path = machine.cliPaths[resolved.provider];
  const name = machine.machine.name;
  return {
    unavailable: path
      ? `The ${label} CLI wasn't found at ${path} on ${name}.`
      : `The ${label} CLI (${PROVIDERS[resolved.provider].cli}) wasn't found on ${name}'s PATH.`,
    ...available,
    setUp: {
      entryId: cliPathRowId(
        resolved.provider,
        machine.machine.id,
        (primaryId ?? machine.machine.id) === machine.machine.id,
      ),
      label: `Set the ${label} CLI path`,
    },
  };
}

/** The providers that can be picked for the user's own MCP servers: each one switched on, by label. */
export function mcpProviderItems(settings: Pick<AppSettings, "providers">): { value: AgentHarness; label: string }[] {
  return OFFERED_HARNESSES.filter((id) => settings.providers.some((p) => p.id === id && p.enabled)).map((id) => ({
    value: id,
    label: PROVIDERS[id].label,
  }));
}

/** The provider select's value for "whichever has the server". */
export const AUTOMATIC = "automatic";

/**
 * The provider select of a ticket system or an automation whose tools name the user's own MCP servers: Automatic first,
 * which takes the one that has them (ADR 0022), and what is wrong with the choice, if anything: on the first machine
 * chosen for it where something is, else on them all where some of it can go to any. A list that couldn't be read warns of nothing.
 */
export function mcpProviderSelect(
  settings: Pick<AppSettings, "providers">,
  picked: AgentHarness | null,
  { servers, lists, pinned, any, listed }: PlacedUserMcp,
): { items: { value: string; label: string }[]; warning: string | null } {
  const on = mcpProviderItems(settings);
  const items: { value: string; label: string }[] = [{ value: AUTOMATIC, label: "Automatic" }, ...on];
  if (picked && !on.some((item) => item.value === picked)) {
    items.push({ value: picked, label: `${PROVIDERS[picked].label} (off)` });
  }
  const looked = picked ? [picked] : on.map((item) => item.value);
  const places = [...pinned, ...(any ? [{ machine: null, lists, listed }] : [])];
  const warnings = places.flatMap((place) => mcpWarning(servers, looked, picked, place) ?? []);
  return { items, warning: warnings[0] ?? null };
}

/** `machine` null: it can run on any, or any it may go to (`listed`), and `lists` has what the best of them has. */
function mcpWarning(
  servers: readonly string[],
  looked: readonly AgentHarness[],
  picked: AgentHarness | null,
  { machine, lists, listed }: { machine: string | null; lists: UserMcp["lists"]; listed?: boolean | undefined },
): string | null {
  if (servers.length === 0 || looked.length === 0) return null;
  if (looked.some((id) => mcpServersIn(lists[id], servers) !== "lacks")) return null;
  const named = (list: readonly string[]) => list.map((s) => `"${s}"`).join(", ");
  // Several servers may each be on some machine, but a run needs them on the one it goes to.
  const together = machine === null && servers.length > 1;
  const where = machine ? ` on ${machine}` : listed ? " on a machine it can run on" : together ? " on one machine" : "";
  if (picked) {
    const { label } = PROVIDERS[picked];
    if (together) {
      return `${label} doesn't have all of ${named(servers)}${where}: set up what's missing there, or choose Automatic.`;
    }
    const missing = servers.filter((server) => !lists[picked]?.includes(server));
    const one = missing.length === 1;
    return `${named(missing)} ${one ? "isn't" : "aren't"} installed in ${label}${where}: set ${one ? "it" : "them"} up there, or choose Automatic.`;
  }
  const them = servers.length === 1 ? "it" : "them";
  const tried = looked.map((id) => PROVIDERS[id].label).join(", ");
  return `No provider has ${named(servers)}${where} (looked in ${tried}): set ${them} up in one of them.`;
}
