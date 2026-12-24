// Pure helpers for Settings → Providers: what each provider's dot says, and what the list and the Add provider
// dialog show. Detection comes from `GET /api/providers` (useProviders).
import type { AgentHarness } from "@repo/contracts";
import {
  OFFERED_HARNESSES,
  OFFERED_PROVIDERS,
  PROVIDERS,
  ProviderId,
  providerOffered,
  type AppSettings,
  mcpServersIn,
  type UserMcp,
  HandoffTarget,
  type MachineProviders,
  type OperationSettings,
  type ProviderSetting,
  type ProviderStatus,
  relaxedNotes,
  requestNeeds,
  resolveOperationModel,
} from "@repo/contracts";
import type { IntegrationDot, IntegrationTone } from "./integrations.logic";

const dot = (tone: IntegrationTone, label: string): IntegrationDot => ({ tone, label });

/** T3 Code: green once a saved token connects, amber when something is wrong, grey when it isn't set up. */
export function t3Dot(t3: ProviderStatus["t3"] | undefined): IntegrationDot {
  if (!t3) return dot("muted", "Checking");
  if (!t3.detected) return dot("muted", "Not detected");
  if (!t3.tokenSet) return dot("muted", "Detected, not connected");
  if (t3.liveStatus === "error") return dot("warning", t3.error ?? "Connection failed");
  return dot("success", t3.liveStatus === "ok" ? "Connected" : "Token saved");
}

/**
 * A CLI provider: green when its CLI runs and the board's MCP server is registered with it, amber with the reason when
 * either is missing. A CLI that doesn't run is only named: the card's Not working line under it says why. Whether the
 * harness reports the server as connected is detail, not a condition: it can't always tell.
 */
export function cliDot(
  name: string,
  status: Pick<ProviderStatus, "cli" | "mcp"> | undefined,
  /** The request for the status failed, so there is none to wait for. */
  failed = false,
): IntegrationDot {
  if (!status?.cli) return failed ? dot("warning", `Couldn't check ${name}`) : dot("muted", "Checking");
  if (!status.cli.found) {
    return dot("warning", `${name} CLI not working`);
  }
  const mcp = status.mcp;
  if (!mcp) return dot("success", "Ready");
  if (!mcp.registered) return dot("warning", "MCP server not registered");
  // Added for one project only: `claude mcp list` can't confirm it, and it isn't there in other folders.
  if (mcp.scope === "local" && mcp.connected === null) {
    return dot("warning", "MCP server is registered for one project only: add it with --scope user");
  }
  if (mcp.connected === false) {
    return dot("success", `Ready, but ${name} reports the MCP server as not connected`);
  }
  return dot("success", "Ready");
}

/** A provider's dot in the list and its editor: grey while switched off, else what detection found. */
export function providerDot(
  id: ProviderId,
  status: ProviderStatus | undefined,
  setting: Pick<ProviderSetting, "enabled"> | undefined,
  failed = false,
): IntegrationDot {
  if (setting && !setting.enabled) return dot("muted", "Off");
  if (id === "t3-code")
    return status ? t3Dot(status.t3) : failed ? dot("warning", "Couldn't check T3 Code") : t3Dot(undefined);
  return cliDot(PROVIDERS[id].label, status, failed);
}

/** The line under a provider's name in the list: its CLI version, T3 Code's origin, or why neither is there. */
export function providerSubtitle(id: ProviderId, status: ProviderStatus | undefined): string | null {
  if (!status) return null;
  if (id === "t3-code") {
    if (!status.t3?.detected) return "Not running";
    return status.t3.label ?? status.t3.origin ?? "Running";
  }
  if (!status.cli?.found) return "CLI not found";
  return status.cli.version ? versionOf(status.cli.version) : "Installed";
}

/** "2.1.30 (Claude Code)" → "v2.1.30": the number, when the CLI prints one. */
export function versionOf(raw: string): string {
  const match = /\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/.exec(raw);
  return match ? `v${match[0]}` : raw;
}

/** What the Add provider dialog says about a provider not added yet: whether this machine has it. */
export function detectionLabel(
  id: ProviderId,
  status: ProviderStatus | undefined,
): {
  tone: IntegrationTone;
  label: string;
} {
  if (!status) return { tone: "muted", label: "Checking…" };
  if (id === "t3-code") {
    return status.t3?.detected ? { tone: "success", label: "Running" } : { tone: "muted", label: "Not running" };
  }
  if (status.cli?.found) {
    return {
      tone: "success",
      label: status.cli.version ? `Installed · ${versionOf(status.cli.version)}` : "Installed",
    };
  }
  return { tone: "muted", label: "Not found" };
}

/** The providers the Add provider dialog offers: every offered one not added yet, in the registry's order. */
export function addableProviders(providers: readonly Pick<ProviderSetting, "id">[]): ProviderId[] {
  return OFFERED_PROVIDERS.filter((id) => !providers.some((p) => p.id === id));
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

/** The list without a provider. */
export const withoutProvider = (providers: readonly ProviderSetting[], id: ProviderId): ProviderSetting[] =>
  providers.filter((p) => p.id !== id);

/**
 * The provider the editor shows: the one in `?provider=` (a link or a search result can name one not added yet, which
 * the editor offers to add), else the first added, else none (the empty state).
 */
export function selectedProvider(
  providers: readonly Pick<ProviderSetting, "id">[],
  requested: string | null | undefined,
): ProviderId | null {
  const parsed = ProviderId.safeParse(requested);
  if (parsed.success && providerOffered(parsed.data)) return parsed.data;
  return shownProviders(providers)[0]?.id ?? null;
}

/**
 * What the provider's entry tells the user about the lockdowns its headless CLI keeps only in part (ADR 0022): plain
 * notes, nothing to accept or switch. Empty for a provider that keeps them all, or that runs nothing headless.
 */
export function providerNotes(id: ProviderId): string[] {
  const harness = PROVIDERS[id].harness;
  return harness ? relaxedNotes(harness) : [];
}

/**
 * A provider's row on the Providers page: on the surface only that one in use isn't held to every limit (ADR 0022: a
 * note, nothing to accept); what it is for and the notes themselves are behind its info.
 */
export function providerRow(id: ProviderId, on: boolean): { info: string; status: string | null } {
  const notes = providerNotes(id);
  return {
    info: [PROVIDERS[id].blurb, ...notes].join(" "),
    status: on && notes.length > 0 ? "Not held to every limit." : null,
  };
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
  setUp: { entryId: string; label: string } | null;
}

const OPEN_PROVIDERS = { entryId: "agents.providers", label: "Open Providers" };
const OPEN_FLEET = { entryId: "server.fleet", label: "Open Cortex" };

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
 * The id of a provider's CLI path row on a machine's card. The first card's is the provider's own
 * (`agents.providers.codex.cli-path`), which links and search open; every other card's names its machine.
 */
export function cliPathRowId(provider: ProviderId, machineId: string, primary: boolean): string {
  return primary
    ? `agents.providers.${provider}.cli-path`
    : `agents.providers.machine-${machineId}.${provider}.cli-path`;
}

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
 * which takes the one that has them (ADR 0022), and what is wrong with the choice, if anything. A list that couldn't be
 * read warns of nothing.
 */
export function mcpProviderSelect(
  settings: Pick<AppSettings, "providers">,
  picked: AgentHarness | null,
  userMcp: UserMcp,
): { items: { value: string; label: string }[]; warning: string | null } {
  const on = mcpProviderItems(settings);
  const items: { value: string; label: string }[] = [{ value: AUTOMATIC, label: "Automatic" }, ...on];
  if (picked && !on.some((item) => item.value === picked)) {
    items.push({ value: picked, label: `${PROVIDERS[picked].label} (off)` });
  }
  const { servers, lists } = userMcp;
  const looked = picked ? [picked] : on.map((item) => item.value);
  const lacking = looked.filter((id) => mcpServersIn(lists[id], servers) === "lacks");
  if (servers.length === 0 || looked.length === 0 || lacking.length < looked.length) return { items, warning: null };
  if (picked) {
    const missing = servers.filter((server) => !lists[picked]?.includes(server));
    const one = missing.length === 1;
    return {
      items,
      warning: `${missing.map((s) => `"${s}"`).join(", ")} ${one ? "isn't" : "aren't"} installed in ${PROVIDERS[picked].label}: set ${one ? "it" : "them"} up there, or choose Automatic.`,
    };
  }
  const one = servers.length === 1;
  return {
    items,
    warning: `No provider has ${servers.map((s) => `"${s}"`).join(", ")} (looked in ${looked.map((id) => PROVIDERS[id].label).join(", ")}): set ${one ? "it" : "them"} up in one of them.`,
  };
}
