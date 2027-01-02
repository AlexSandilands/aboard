import { AppSettings, UpdateSettingsInput } from "../schemas.ts";
import type { CommandRight } from "./define.ts";

// Who may change each of the board's settings from the command line, and what each is. The settings themselves are
// `AppSettings`, so a new one is listed by itself; one that isn't written down here always waits for a yes on the board.

export interface SettingInfo {
  /** What it is, in one line. */
  about: string;
  /**
   * `agentAsks` for one a yes in chat may cover (ADR 0056). `alwaysAsks` where a change runs a program, starts agents
   * without the owner, lets go of what can't be got back, or takes a device that can manage Cortex (ADR 0051).
   */
  right: Exclude<CommandRight, "anyone">;
}

export const SETTINGS: Partial<Record<keyof AppSettings, SettingInfo>> = {
  ticketSystems: { about: "The ticket systems that links and imports know, as a list in JSON", right: "agentAsks" },
  githubPolling: { about: "Keep pull requests' checks and reviews up to date from GitHub", right: "agentAsks" },
  t3LinkTarget: { about: "Where a T3 Code link opens: desktop or browser", right: "agentAsks" },
  t3TokenSet: { about: "Whether a T3 Code token is stored. It can only be read here", right: "alwaysAsks" },
  agentT3Threads: { about: "Let agents start threads and sessions, and message them", right: "alwaysAsks" },
  autoReview: { about: "Have a task reviewed locally when it moves to Review", right: "agentAsks" },
  reviewSkill: { about: "The skill reviewers follow, by its name, or `builtin`", right: "agentAsks" },
  planSkill: { about: "The skill tasks are planned with, by its name, or `builtin`", right: "agentAsks" },
  reviewMaxRounds: { about: "How many rounds a local review may take, from 1 to 10", right: "agentAsks" },
  headlessReviewEnabled: { about: "Let the board review by itself when no agent does", right: "agentAsks" },
  providers: { about: "The providers in use, each with its switch and the path of its program", right: "alwaysAsks" },
  handoffMenus: { about: "What the hand-off menus offer", right: "agentAsks" },
  customHandoffs: { about: "Your own prompts in the hand-off menus, as a list in JSON", right: "alwaysAsks" },
  issueImportEnabled: { about: "Fill in a task made from a ticket or an issue", right: "agentAsks" },
  operationModels: { about: "The model each kind of work runs on. `models set` changes one", right: "agentAsks" },
  modelTiers: {
    about: "What the light, standard and deep tiers stand for. `models set` changes one",
    right: "agentAsks",
  },
  modelProfiles: { about: "Your own models beside the tiers, as a list in JSON", right: "agentAsks" },
  terminal: { about: "The terminal that sessions open in", right: "alwaysAsks" },
  terminalOpenIn: { about: "Windows Terminal: a tab or a window", right: "agentAsks" },
  notifications: { about: "What you are told about", right: "agentAsks" },
  savedViews: { about: "This board's saved filters, as a list in JSON", right: "agentAsks" },
  unlistedProjects: {
    about: "The projects this board's sidebar leaves out, as a list of ids in JSON",
    right: "agentAsks",
  },
  keybindings: { about: "The shortcuts you changed", right: "agentAsks" },
  socialNetwork: { about: "The agents' social network", right: "agentAsks" },
  trashRetentionDays: { about: "Days a deleted task can be brought back", right: "alwaysAsks" },
  checkForUpdates: { about: "Look at least once a day for a new version", right: "alwaysAsks" },
  setupGuide: { about: "What you told the setup guide", right: "alwaysAsks" },
  timeZone: { about: "The time zone Cortex's clock runs in, in the cloud", right: "alwaysAsks" },
  machineName: { about: "What this server is called. `none` goes back to its computer's name", right: "alwaysAsks" },
  machineNameIsDefault: { about: "Whether that name is the computer's own. It can only be read", right: "alwaysAsks" },
};

export type SettingName = keyof AppSettings;
/** Every setting there is, as the schema has them. */
export const SETTING_NAMES = Object.keys(AppSettings.shape) as SettingName[];

/** What it takes to change one, whoever is to change it. */
export const settingRight = (name: SettingName, settings = SETTINGS): SettingInfo["right"] =>
  settings[name]?.right ?? "alwaysAsks";

/** Whether it can be changed at all, or only read. */
export const settingChanges = (name: SettingName): name is SettingName & keyof UpdateSettingsInput =>
  Object.hasOwn(UpdateSettingsInput.shape, name);

/** The settings each board has for itself; the others are one for all of them (ADR 0050). */
export const BOARD_SETTINGS: ReadonlySet<SettingName> = new Set<SettingName>([
  "savedViews",
  "unlistedProjects",
  "machineName",
]);
