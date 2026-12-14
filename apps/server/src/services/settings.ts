import { hostname } from "node:os";
import {
  HostedRunnerSetting,
  T3Access,
  AGENT_HARNESSES,
  AgentHarness,
  CliModel,
  cliEffortFor,
  CUSTOM_HANDOFFS_MAX,
  CustomHandoff,
  DEFAULT_HANDOFF_MENUS,
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_REVIEW_MAX_ROUNDS,
  DEFAULT_TRASH_RETENTION_DAYS,
  EMPTY_MODEL_TIERS,
  ModelPriceOverrides,
  type AppSettings,
  machineNameFrom,
  MODEL_PROFILES_MAX,
  ModelProfile,
  type ModelTiers,
  type ModelTierSetting,
  type NotificationKind,
  type NotificationSettings,
  readOperationModels,
  PROVIDERS,
  ProviderSetting,
  providerOffered,
  type SavedViews,
  sanitizeKeybindingOverrides,
  TicketSystem,
  localTimeZone,
  sameTimeZone,
} from "@repo/contracts";
import { PROVIDERS_DETECT_SEED_KEY } from "../db/codeMigrations.ts";
import type { Repos } from "../db/repos/index.ts";
import { AppError } from "../errors.ts";
import { SAIL_ENGINE_KEY } from "./sail.ts";
import type { Core, Effects } from "./core.ts";
import { GENERAL_PROJECT_KEY } from "./projects.ts";
import { applyTimeZone, keepingClock, storedTimeZone, TIME_ZONE_KEY } from "./timeZone.ts";
import type { SettingsService } from "./types.ts";

/** Whether this board hosts a runner for another board (hostedRunner.ts). This machine's, so never exported. */
export const HOSTED_RUNNER_KEY = "hostedRunner";
/** What the stored T3 token allows, known only when it came from a pairing link. This machine's, like the token. */
const T3_ACCESS_KEY = "t3Access";
/** When the time zone last moved the clock, an instant. It goes with the zone, so never exported either. */
export const TIME_ZONE_CHANGED_KEY = "timeZoneChangedAt";

/**
 * In the first board's settings: what it last held of the server's (boards/mirror.ts). Goes with its table of devices, so
 * a restore that replaces that table drops it.
 */
export const SERVER_COPY_KEY = "serverCopy";

type StoredSettings = Omit<AppSettings, "t3TokenSet" | "machineName" | "machineNameIsDefault"> & {
  t3Token: string | null;
  /** Null follows the host name. */
  machineName: string | null;
};

const DEFAULTS: StoredSettings = {
  ticketSystems: [],
  githubPolling: true,
  t3LinkTarget: "desktop",
  t3Token: null,
  agentT3Threads: false,
  autoReview: false,
  reviewSkill: { source: "builtin" },
  planSkill: { source: "builtin" },
  reviewMaxRounds: DEFAULT_REVIEW_MAX_ROUNDS,
  headlessReviewEnabled: false,
  providers: [],
  mcpProvider: null,
  handoffMenus: DEFAULT_HANDOFF_MENUS,
  customHandoffs: [],
  headlessReviewBudgetUsd: 2,
  issueImportEnabled: true,
  operationModels: {},
  issueImportBudgetUsd: 0.5,
  modelTiers: EMPTY_MODEL_TIERS,
  modelProfiles: [],
  terminal: { kind: "auto" },
  terminalOpenIn: "tab",
  notifications: DEFAULT_NOTIFICATION_SETTINGS,
  savedViews: [],
  keybindings: {},
  socialNetwork: false,
  automationVariables: [],
  trashRetentionDays: DEFAULT_TRASH_RETENTION_DAYS,
  modelPriceOverrides: {},
  modelPriceFetch: true,
  backupEnabled: false,
  backupDir: null,
  backupRemote: null,
  backupIntervalMinutes: 60,
  machineName: null,
  timeZone: null,
};

/**
 * Settings written to a backup, as an allow-list so a new key (a secret, a machine-specific path) stays out until
 * someone decides otherwise. Left out: the T3 token, and the terminal, backup (with the machine's name) and skill sync (services/skillSync.ts)
 * settings, which describe this machine; a cloud server's time zone, which its next browser fills in; and the social network's switch, which goes with its posts (never backed up). A forced restore keeps them
 * from the database it replaces. Sail's engine settings are stored beside
 * these (services/sail.ts) and exported too; its pause is not, so a restore can't lift Pause Sail.
 */
export const EXPORTED_SETTINGS: ReadonlySet<string> = new Set<string>([
  SAIL_ENGINE_KEY,
  // Goes with the projects, so a restore doesn't make a second General.
  GENERAL_PROJECT_KEY,
  ...([
    "ticketSystems",
    "githubPolling",
    "t3LinkTarget",
    "agentT3Threads",
    "autoReview",
    "reviewSkill",
    "planSkill",
    "reviewMaxRounds",
    "headlessReviewEnabled",
    "providers",
    "mcpProvider",
    "handoffMenus",
    "customHandoffs",
    "headlessReviewBudgetUsd",
    "issueImportEnabled",
    "operationModels",
    "issueImportBudgetUsd",
    "modelTiers",
    "modelProfiles",
    "notifications",
    "savedViews",
    "keybindings",
    "automationVariables",
    "trashRetentionDays",
    "modelPriceOverrides",
    "modelPriceFetch",
  ] satisfies Array<keyof StoredSettings>),
]);

/**
 * Settings older versions exported that a migration since converted (036_ticket_systems_settings turns the Jira ones
 * into a ticket system, 039_review_model renames headlessReviewModel, 040_providers_settings moves the CLI paths into
 * providers, 041_operation_models moves reviewModel and issueImportModel into operationModels,
 * 069_sail_fleet_logbook_values renames autopilotEngine). A restore loads them with an old backup so that migration sees them; they never reach a
 * database at the current schema.
 */
export const RETIRED_EXPORTED_SETTINGS: ReadonlySet<string> = new Set([
  "jiraBaseUrl",
  "issueImportJiraTools",
  "headlessReviewModel",
  "headlessReviewCli",
  "copilotCli",
  "codexCli",
  "reviewModel",
  "issueImportModel",
  "autopilotEngine",
]);

/**
 * A tier's CLI models with blanks dropped. Each goes on a command line as `--model`, so one that isn't a CliModel is
 * refused.
 */
function cliModels(cli: ModelTierSetting["cli"]): ModelTierSetting["cli"] {
  if (!cli) return undefined;
  const entries = Object.entries(cli).flatMap(([harness, model]) => {
    const value = model?.trim();
    if (!value) return [];
    if (!CliModel.safeParse(value).success) throw new AppError("VALIDATION", `Not a model name: ${value}`);
    return [[harness, value] as const];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/**
 * A tier's CLI efforts for the harnesses that have a model set: without one there is nothing for the effort to go
 * with, so a leftover from a cleared model is dropped. The levels themselves are checked by the schema.
 */
function cliEfforts(
  efforts: ModelTierSetting["cliEffort"],
  cli: ModelTierSetting["cli"],
): ModelTierSetting["cliEffort"] {
  if (!efforts || !cli) return undefined;
  for (const [harness, effort] of Object.entries(efforts)) {
    if (cli[harness as AgentHarness] && !cliEffortFor(harness as AgentHarness, effort)) {
      throw new AppError("VALIDATION", `${AGENT_HARNESSES[harness as AgentHarness].label} has no effort ${effort}`);
    }
  }
  const entries = Object.entries(efforts).filter(([harness]) => cli[harness as keyof typeof cli]);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** The given tiers over the current ones. Blank descriptions are stored as none, so the T3 label fallback applies. */
const mergeModelTiers = (current: ModelTiers, input: Partial<ModelTiers>): ModelTiers => ({
  ...current,
  ...Object.fromEntries(
    Object.entries(input).map(([tier, setting]) => {
      const { cli: _cli, cliEffort: _cliEffort, ...rest } = setting;
      const cli = cliModels(setting.cli);
      const cliEffort = cliEfforts(setting.cliEffort, cli);
      return [
        tier,
        {
          ...rest,
          description: setting.description?.trim() || null,
          ...(cli ? { cli } : {}),
          ...(cliEffort ? { cliEffort } : {}),
        },
      ];
    }),
  ),
});

/** Custom models as stored: blank descriptions as none and CLI models checked, like a tier's. */
const storedProfiles = (profiles: readonly ModelProfile[]): ModelProfile[] =>
  profiles.map((profile) => {
    const { cli: _cli, cliEffort: _cliEffort, ...rest } = profile;
    const cli = cliModels(profile.cli);
    const cliEffort = cliEfforts(profile.cliEffort, cli);
    return {
      ...rest,
      description: profile.description?.trim() || null,
      ...(cli ? { cli } : {}),
      ...(cliEffort ? { cliEffort } : {}),
    };
  });

/**
 * The stored custom models, each read on its own: one that no longer parses (a hand edit, a limit changed since) is
 * dropped rather than the whole list, which the next edit would then overwrite. A repeated id keeps its first.
 */
export function storedProfileList(stored: unknown): ModelProfile[] {
  const profiles: ModelProfile[] = [];
  for (const entry of Array.isArray(stored) ? stored : []) {
    const parsed = ModelProfile.safeParse(entry);
    if (parsed.success && !profiles.some((p) => p.id === parsed.data.id)) profiles.push(parsed.data);
  }
  return profiles.slice(0, MODEL_PROFILES_MAX);
}

/**
 * The stored custom hand-offs, each read on its own like custom models: one that no longer parses is dropped rather
 * than the whole list, and a repeated id keeps its first.
 */
export function storedHandoffList(stored: unknown): CustomHandoff[] {
  const handoffs: CustomHandoff[] = [];
  for (const entry of Array.isArray(stored) ? stored : []) {
    const parsed = CustomHandoff.safeParse(entry);
    if (parsed.success && !handoffs.some((h) => h.id === parsed.data.id)) handoffs.push(parsed.data);
  }
  return handoffs.slice(0, CUSTOM_HANDOFFS_MAX);
}

/** A hand-off as stored: an empty project list shows it nowhere, which nobody means, so it is stored as everywhere. */
const normalizeHandoff = (handoff: CustomHandoff): CustomHandoff => ({
  ...handoff,
  projectIds: handoff.projectIds?.length ? [...new Set(handoff.projectIds)] : null,
});

/** A provider as stored: a blank CLI path is none, so the CLI is looked up on PATH. */
const normalizeProvider = (provider: ProviderSetting): ProviderSetting => ({
  id: provider.id,
  enabled: provider.enabled,
  cliPath: provider.cliPath?.trim() || null,
});

/**
 * The stored providers, each read on its own like custom models: one that no longer parses (a hand edit, a provider
 * since dropped) is skipped rather than the whole list, and a repeated id keeps its first. One the board doesn't offer
 * (`ProviderInfo.offered`) is kept, so its CLI path survives until it is offered again, but reads as off.
 */
export function storedProviderList(stored: unknown): ProviderSetting[] {
  const providers: ProviderSetting[] = [];
  for (const entry of Array.isArray(stored) ? stored : []) {
    const parsed = ProviderSetting.safeParse(entry);
    if (parsed.success && !providers.some((p) => p.id === parsed.data.id)) {
      const provider = normalizeProvider(parsed.data);
      providers.push(providerOffered(provider.id) ? provider : { ...provider, enabled: false });
    }
  }
  return providers;
}

/**
 * The list to store: a provider the board doesn't offer can't be switched on, and is kept only when it is already
 * stored (with its CLI path, for when it is offered again). The web sends the whole list back with it off, and a board
 * pushes its own list to its machines (MACHINE_SETTING_KEYS), so an off entry new to this list is dropped, not refused.
 */
function offeredProviderList(next: readonly ProviderSetting[], current: readonly ProviderSetting[]): ProviderSetting[] {
  return next.filter((provider) => {
    if (providerOffered(provider.id)) return true;
    if (provider.enabled) throw new AppError("VALIDATION", `${PROVIDERS[provider.id].label} can't be added yet`);
    return current.some((p) => p.id === provider.id);
  });
}

/** Notification settings as stored: only what the user set. */
interface StoredNotificationSettings {
  muteInQuietHours?: boolean;
  kinds?: Partial<Record<NotificationKind, boolean>>;
}

/** The stored notification settings over the defaults, so a kind added later follows its default. */
const mergeNotificationSettings = (stored: StoredNotificationSettings | undefined): NotificationSettings => ({
  muteInQuietHours: stored?.muteInQuietHours ?? DEFAULT_NOTIFICATION_SETTINGS.muteInQuietHours,
  kinds: { ...DEFAULT_NOTIFICATION_SETTINGS.kinds, ...stored?.kinds },
});

/**
 * A ticket system as stored: optional fields left blank are left out (an empty key pattern would match anywhere), and
 * repeated import tools are dropped.
 */
const normalizeTicketSystem = (system: TicketSystem): TicketSystem => {
  const { keyPattern, urlPattern, linkTemplate, ...rest } = system;
  return {
    ...rest,
    ...(keyPattern ? { keyPattern } : {}),
    ...(urlPattern ? { urlPattern } : {}),
    ...(linkTemplate ? { linkTemplate } : {}),
    importTools: [...new Set(system.importTools)],
  };
};

/** The stored systems that are still valid; one that isn't (hand-edited, say) is skipped rather than failing reads. */
const storedTicketSystems = (stored: unknown): TicketSystem[] =>
  Array.isArray(stored)
    ? stored.flatMap((s) => {
        const parsed = TicketSystem.safeParse(s);
        return parsed.success ? [normalizeTicketSystem(parsed.data)] : [];
      })
    : [];

/** The stored board-wide provider for the user's own MCP servers, or null for one the board doesn't offer. */
function storedMcpProvider(value: unknown): AgentHarness | null {
  const parsed = AgentHarness.safeParse(value);
  return parsed.success && providerOffered(parsed.data) ? parsed.data : null;
}

/** Stored settings over their defaults. Also read by summaries, which derive review state from max rounds. */
export function loadSettings(repos: Repos): StoredSettings {
  const stored = repos.settings.all();
  const pick = <K extends keyof StoredSettings>(key: K): StoredSettings[K] =>
    stored.has(key) ? (stored.get(key) as StoredSettings[K]) : DEFAULTS[key];
  return {
    ...(Object.fromEntries(
      (Object.keys(DEFAULTS) as Array<keyof StoredSettings>).map((key) => [key, pick(key)]),
    ) as unknown as StoredSettings),
    ticketSystems: storedTicketSystems(stored.get("ticketSystems")),
    operationModels: readOperationModels(stored.get("operationModels")),
    // A hand edit that names no provider the board offers follows the only provider switched on, as unset does.
    mcpProvider: storedMcpProvider(stored.get("mcpProvider")),
    timeZone: storedTimeZone(repos),
    modelProfiles: storedProfileList(stored.get("modelProfiles")),
    providers: storedProviderList(stored.get("providers")),
    customHandoffs: storedHandoffList(stored.get("customHandoffs")),
    notifications: mergeNotificationSettings(stored.get("notifications") as StoredNotificationSettings | undefined),
    keybindings: sanitizeKeybindingOverrides(stored.get("keybindings")),
    // A hand-edited value that no longer parses prices nothing rather than failing every read.
    modelPriceOverrides: ModelPriceOverrides.safeParse(stored.get("modelPriceOverrides") ?? {}).data ?? {},
    handoffMenus: { ...DEFAULT_HANDOFF_MENUS, ...(stored.get("handoffMenus") as StoredSettings["handoffMenus"]) },
  };
}

/**
 * The views with the first of each id kept, so a repeated id can't make two rows act as one. Two views can't share a
 * name (ignoring case) either: the sidebar and the palette would list indistinguishable entries.
 */
const uniqueViews = (views: SavedViews): SavedViews => {
  const kept = views.filter((view, index) => views.findIndex((v) => v.id === view.id) === index);
  const names = new Set<string>();
  for (const view of kept) {
    const name = view.name.toLowerCase();
    if (names.has(name)) throw new AppError("VALIDATION", `A view named "${view.name}" already exists`);
    names.add(name);
  }
  return kept;
};

/** App settings stored as key/value JSON. The T3 token never leaves the server. */
export function createSettingsService(
  core: Core,
  deps: {
    /** A cloud server, which alone has a time zone of its own. */
    inCloud: boolean;
    /** The clock went to another zone, inside the write that moved it. */
    clockMoved: () => void;
    /** Tells every board here that the zone is now `zone`, and whether that moved the clock; this one alone unless set. */
    zoneSet?: (zone: string, moved: boolean) => void;
    /** What this board is called until it is given a name; null for the computer's host name. */
    defaultMachineName?: () => string | null;
  },
): SettingsService {
  const { repos, server } = core;
  const load = (): StoredSettings => ({ ...loadSettings(repos), timeZone: storedTimeZone(server) });

  const timeZoneIs = (zone: string, moved: boolean): void =>
    core.write((fx) => {
      fx.timeZone(zone);
      if (!moved) return;
      deps.clockMoved();
      fx.sail();
    });
  const zoneSet = deps.zoneSet ?? timeZoneIs;
  const zoneNeedsCloud = (): void => {
    if (deps.inCloud) return;
    throw new AppError("VALIDATION", "A board on a computer goes by that computer's clock: it has no time zone to set");
  };

  const setTimeZone = (zone: string): void => {
    const moved = !sameTimeZone(zone, localTimeZone());
    keepingClock(() =>
      server.write(() => {
        server.settings.set(TIME_ZONE_KEY, zone);
        if (moved) server.settings.set(TIME_ZONE_CHANGED_KEY, core.now().toISOString());
        // Before any board is told: the schedules start again by the new clock.
        if (moved) applyTimeZone(zone);
        zoneSet(zone, moved);
      }),
    );
  };

  const get = (): AppSettings => {
    const { t3Token, machineName, ...rest } = load();
    return {
      ...rest,
      timeZone: deps.inCloud ? rest.timeZone : null,
      t3TokenSet: Boolean(t3Token),
      machineName: machineName ?? deps.defaultMachineName?.() ?? machineNameFrom(hostname()),
      machineNameIsDefault: machineName === null,
    };
  };

  return {
    get,
    update(input) {
      const save = (fx: Effects) => {
        const blankToNull = (v: string | null) => (v ? v : null);
        if (input.ticketSystems !== undefined) {
          repos.settings.set("ticketSystems", input.ticketSystems.map(normalizeTicketSystem));
        }
        if (input.githubPolling !== undefined) repos.settings.set("githubPolling", input.githubPolling);
        if (input.t3LinkTarget !== undefined) repos.settings.set("t3LinkTarget", input.t3LinkTarget);
        if (input.agentT3Threads !== undefined) repos.settings.set("agentT3Threads", input.agentT3Threads);
        if (input.t3Token !== undefined) {
          const token = blankToNull(input.t3Token);
          // What the old token allowed says nothing about a new one.
          if (token !== load().t3Token) repos.settings.delete(T3_ACCESS_KEY);
          repos.settings.set("t3Token", token);
        }
        if (input.autoReview !== undefined) repos.settings.set("autoReview", input.autoReview);
        if (input.reviewSkill !== undefined) repos.settings.set("reviewSkill", input.reviewSkill);
        if (input.planSkill !== undefined) repos.settings.set("planSkill", input.planSkill);
        if (input.reviewMaxRounds !== undefined && input.reviewMaxRounds !== load().reviewMaxRounds) {
          repos.settings.set("reviewMaxRounds", input.reviewMaxRounds);
          // Whether a review is stuck depends on the limit, so reviewed cards change with it.
          for (const taskId of repos.reviews.taskIds()) fx.task(taskId);
        }
        if (input.headlessReviewEnabled !== undefined) {
          repos.settings.set("headlessReviewEnabled", input.headlessReviewEnabled);
        }
        if (input.providers !== undefined) {
          repos.settings.set(
            "providers",
            offeredProviderList(input.providers, load().providers).map(normalizeProvider),
          );
          fx.providers();
        }
        if (input.mcpProvider !== undefined) {
          if (input.mcpProvider !== null && !providerOffered(input.mcpProvider)) {
            throw new AppError("VALIDATION", `${AGENT_HARNESSES[input.mcpProvider].label} can't be added yet`);
          }
          repos.settings.set("mcpProvider", input.mcpProvider);
        }
        if (input.handoffMenus !== undefined) {
          repos.settings.set("handoffMenus", { ...load().handoffMenus, ...input.handoffMenus });
        }
        if (input.customHandoffs !== undefined) {
          repos.settings.set("customHandoffs", input.customHandoffs.map(normalizeHandoff));
        }
        if (input.headlessReviewBudgetUsd !== undefined) {
          repos.settings.set("headlessReviewBudgetUsd", input.headlessReviewBudgetUsd);
        }
        if (input.issueImportEnabled !== undefined) repos.settings.set("issueImportEnabled", input.issueImportEnabled);
        if (input.operationModels !== undefined) {
          const next = { ...load().operationModels };
          for (const [op, choice] of Object.entries(input.operationModels)) {
            if (choice === null) delete next[op as keyof typeof next];
            else if (choice !== undefined) next[op as keyof typeof next] = choice;
          }
          repos.settings.set("operationModels", next);
        }
        if (input.issueImportBudgetUsd !== undefined) {
          repos.settings.set("issueImportBudgetUsd", input.issueImportBudgetUsd);
        }
        if (input.backupEnabled !== undefined) repos.settings.set("backupEnabled", input.backupEnabled);
        if (input.backupDir !== undefined) repos.settings.set("backupDir", blankToNull(input.backupDir));
        if (input.backupRemote !== undefined) repos.settings.set("backupRemote", blankToNull(input.backupRemote));
        if (input.backupIntervalMinutes !== undefined) {
          repos.settings.set("backupIntervalMinutes", input.backupIntervalMinutes);
        }
        if (input.machineName !== undefined) repos.settings.set("machineName", input.machineName);
        if (input.terminal !== undefined) repos.settings.set("terminal", input.terminal);
        if (input.terminalOpenIn !== undefined) repos.settings.set("terminalOpenIn", input.terminalOpenIn);
        if (input.modelTiers !== undefined)
          repos.settings.set("modelTiers", mergeModelTiers(load().modelTiers, input.modelTiers));
        if (input.modelProfiles !== undefined) {
          repos.settings.set("modelProfiles", storedProfiles(input.modelProfiles));
        }
        if (input.savedViews !== undefined) repos.settings.set("savedViews", uniqueViews(input.savedViews));
        if (input.keybindings !== undefined) repos.settings.set("keybindings", input.keybindings);
        if (input.socialNetwork !== undefined) repos.settings.set("socialNetwork", input.socialNetwork);
        if (input.trashRetentionDays !== undefined) repos.settings.set("trashRetentionDays", input.trashRetentionDays);
        if (input.modelPriceOverrides !== undefined) {
          repos.settings.set("modelPriceOverrides", input.modelPriceOverrides);
        }
        if (input.modelPriceFetch !== undefined) repos.settings.set("modelPriceFetch", input.modelPriceFetch);
        if (input.automationVariables !== undefined) {
          repos.settings.set("automationVariables", input.automationVariables);
          // Which projects a custom automation still needs a variable in shows on its row.
          fx.sail();
        }
        if (input.notifications !== undefined) {
          const current = load().notifications;
          // Only the switches the user set are stored, not the merged record: a kind that isn't there follows the
          // default, so changing a default later reaches everyone who never touched that switch.
          const stored = repos.settings.all().get("notifications") as StoredNotificationSettings | undefined;
          repos.settings.set("notifications", {
            muteInQuietHours: input.notifications.muteInQuietHours ?? current.muteInQuietHours,
            kinds: { ...stored?.kinds, ...input.notifications.kinds },
          } satisfies StoredNotificationSettings);
        }
      };
      if (input.timeZone !== undefined) zoneNeedsCloud();
      // The zone is the server's, kept apart from this board's: last, so nothing refused above has moved the clock.
      const { timeZone, ...own } = input;
      if (Object.keys(own).length > 0) core.write(save);
      if (timeZone !== undefined) setTimeZone(timeZone);
      return get();
    },
    timeZoneIs,
    fillTimeZone(zone) {
      zoneNeedsCloud();
      const filled = storedTimeZone(server) === null;
      if (filled) setTimeZone(zone);
      return { filled, settings: get() };
    },
    timeZoneChangedAt: () => {
      const at = server.settings.get(TIME_ZONE_CHANGED_KEY);
      return deps.inCloud && typeof at === "string" ? at : null;
    },
    t3Token: () => load().t3Token,
    t3Access: () => T3Access.catch(null).parse(repos.settings.get(T3_ACCESS_KEY) ?? null),
    setT3Access: (access) =>
      core.write(() => {
        if (access === null) repos.settings.delete(T3_ACCESS_KEY);
        else repos.settings.set(T3_ACCESS_KEY, access);
      }),
    hostedRunner: () =>
      HostedRunnerSetting.catch({ enabled: false, bind: "loopback" }).parse(
        server.settings.get(HOSTED_RUNNER_KEY) ?? {},
      ),
    setHostedRunner: (value) => server.write(() => server.settings.set(HOSTED_RUNNER_KEY, value)),
    providersSeedPending: () => repos.settings.all().get(PROVIDERS_DETECT_SEED_KEY) === true,
    clearProvidersSeed: () => core.write(() => repos.settings.delete(PROVIDERS_DETECT_SEED_KEY)),
  };
}
