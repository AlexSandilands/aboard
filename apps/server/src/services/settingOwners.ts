import type { AppSettings } from "@repo/contracts";

/**
 * Whose a stored setting is (ADR 0050). `shared`: one for every board of the server, in `server.sqlite`. `board`: each
 * board's own, in its database. `server`: the server's since before there was one set of settings, written through
 * `core.server` alone (its clock, its GitHub bots).
 *
 * A server without a list of boards (a runner, a test of one board) has one database, which holds all three.
 */
export type SettingOwner = "shared" | "board" | "server";

/** The settings the user makes in Settings: a new one doesn't compile until it is in here. */
type UsersSetting = Exclude<keyof AppSettings, "t3TokenSet" | "machineNameIsDefault"> | "t3Token";
const USERS: Readonly<Record<UsersSetting, SettingOwner>> = {
  ticketSystems: "shared",
  githubPolling: "shared",
  t3LinkTarget: "shared",
  t3Token: "shared",
  agentT3Threads: "shared",
  autoReview: "shared",
  reviewSkill: "shared",
  planSkill: "shared",
  reviewMaxRounds: "shared",
  headlessReviewEnabled: "shared",
  providers: "shared",
  handoffMenus: "shared",
  customHandoffs: "shared",
  issueImportEnabled: "shared",
  operationModels: "shared",
  modelTiers: "shared",
  modelProfiles: "shared",
  terminal: "shared",
  terminalOpenIn: "shared",
  notifications: "shared",
  keybindings: "shared",
  socialNetwork: "shared",
  trashRetentionDays: "shared",
  checkForUpdates: "shared",
  setupGuide: "shared",
  // They name the board's projects.
  savedViews: "board",
  unlistedProjects: "board",
  machineName: "board",
  timeZone: "server",
};

/** What else is kept beside them, by key. */
const OTHERS = {
  // Sail's engine, and what the user said to it.
  sailEngine: "shared",
  sailPaused: "shared",
  sailImprove: "shared",
  sailDismissedHints: "shared",
  skillsOff: "shared",
  // What the T3 token may do, and whether the providers are still to be looked for: each goes with its setting.
  t3Access: "shared",
  boardAccessAuto: "shared",
  providersDetectSeed: "shared",
  generalProjectId: "board",
  instanceId: "board",
  /** What the board last caught up with of the server's: its clock (boards/zone.ts), and Sail (services/shared.ts). */
  zoneFollowed: "board",
  sailFollowed: "board",
  serverCopy: "board",
  boardAccessQuiet: "board",
  // A runner's.
  sailMachineTotals: "board",
  skillInstalls: "board",
  timeZoneChangedAt: "server",
  githubBots: "server",
  boardAccess: "server",
  boardAccessJoined: "server",
} as const satisfies Record<string, SettingOwner>;

/**
 * The keys a service reads and writes settings by (`SettingsRepo`). One that isn't listed here doesn't compile: it would
 * be taken for the board's, and each board would have its own with nothing to say so.
 */
export type SettingKey = UsersSetting | keyof typeof OTHERS;

export const SETTING_OWNERS: Readonly<Record<string, SettingOwner>> = { ...USERS, ...OTHERS };

/** The keys every board shares. */
export const SHARED_SETTINGS: readonly string[] = Object.keys(SETTING_OWNERS).filter(
  (key) => SETTING_OWNERS[key] === "shared",
);

/** The ones shown in Settings, where a change reaches every open window (`settings.changed`). */
export const isUsersSetting = (key: string): boolean => Object.hasOwn(USERS, key);

/** Whether the server's database has the key. One nobody listed is taken for the board's: nothing else reads it. */
export const isServersSetting = (key: string): boolean => (SETTING_OWNERS[key] ?? "board") !== "board";
