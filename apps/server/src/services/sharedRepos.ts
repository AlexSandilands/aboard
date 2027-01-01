import { customAutomationKey, isOnMode, withMachineReplaced, type SailSetting } from "@repo/contracts";
import type { Changes } from "../db/repos/changes.ts";
import type { Repos } from "../db/repos/index.ts";
import type { SailCustomRepo } from "../db/repos/sailCustom.ts";
import type { SailSettingsRepo } from "../db/repos/sailSettings.ts";
import type { SettingsRepo } from "../db/repos/settings.ts";
import type { SkillsRepo } from "../db/repos/skills.ts";
import {
  SAIL_DISMISSED_HINTS_KEY,
  SAIL_ENGINE_KEY,
  SAIL_IMPROVE_KEY,
  SAIL_PAUSED_KEY,
  SKILLS_OFF_KEY,
} from "./sailKeys.ts";
import { isServersSetting, isUsersSetting, type SettingKey } from "./settingOwners.ts";

// One set of settings for every board of a server (ADR 0050): the settings of `SHARED_SETTINGS`, Sail's switches for
// every project, the custom automations and the skills are in `server.sqlite`, and no board keeps a copy. A service
// reads and writes them through its board's repos as it does a task: this is where each call goes to the database that
// has the row, and where a write is noted, so the other boards can follow it (services/shared.ts).

/** The repos of the server's database that hold what every board shares. */
export interface SharedRepos {
  /** Moves with every change to that database (db/repos/changes.ts). */
  changes: Changes;
  settings: SettingsRepo<SettingKey | typeof SWITCHES_KEY>;
  /** Its rows are Sail's switches for every project; a project's or an epic's own are its board's. */
  sailSettings: SailSettingsRepo;
  sailCustom: SailCustomRepo;
  skills: SkillsRepo;
}

/** What a board's write changed of what every board shares. */
export interface SharedChange {
  settings: boolean;
  providers: boolean;
  sail: boolean;
  skills: boolean;
  /** The round limit, by which a review counts as stuck. */
  reviewLimit: boolean;
  /** A custom automation was written: one may be gone, or have lost what it waited for. */
  automations: boolean;
  /**
   * The text or the use of a prompt or a skill may have changed, which decides whether an agent's suggestion for it is
   * still up to date (services/suggestions.ts).
   */
  prompts: boolean;
  /** The automations whose switch for every project was written, each with its row before; null for none. */
  switched: Map<string, SailSetting | null>;
  /** Pause Sail was lifted. */
  lifted: boolean;
}

export const noSharedChange = (): SharedChange => ({
  settings: false,
  providers: false,
  sail: false,
  skills: false,
  reviewLimit: false,
  automations: false,
  prompts: false,
  switched: new Map(),
  lifted: false,
});

/**
 * How often something was switched on for every board, in the server's settings, and the count a board last followed, in
 * its own: one that didn't run then (archived, or it couldn't be opened) starts afresh when it does.
 */
const SWITCHES_KEY = "sailSwitches";
const FOLLOWED_KEY = "sailFollowed";

/** Whether the board has followed every switch so far; `note` says that it has now. */
export const switchesFollowed = (own: SettingsRepo, server: SharedRepos["settings"]) => ({
  upToDate: () => (own.get(FOLLOWED_KEY) ?? 0) === (server.get(SWITCHES_KEY) ?? 0),
  note: () => own.set(FOLLOWED_KEY, server.get(SWITCHES_KEY) ?? 0),
  /** Something was switched: every board that doesn't follow it has to start afresh. */
  switched: () => server.set(SWITCHES_KEY, Number(server.get(SWITCHES_KEY) ?? 0) + 1),
});

const SAILS_SETTINGS: ReadonlySet<string> = new Set([
  SAIL_ENGINE_KEY,
  SAIL_PAUSED_KEY,
  SAIL_IMPROVE_KEY,
  SAIL_DISMISSED_HINTS_KEY,
]);

/**
 * A board's repos, with what every board shares read from and written to `server`. `changing` is called before each such
 * write, inside the board's own: it opens the server's write beside it, and returns the change to note it in.
 */
export function withShared(own: Repos, server: SharedRepos, changing: () => SharedChange): Repos {
  const switches = switchesFollowed(own.settings, server.settings);
  const switched = () => {
    switches.switched();
    switches.note();
  };

  const noteSetting = (key: string, value: unknown): void => {
    const change = changing();
    if (isUsersSetting(key)) change.settings = true;
    if (SAILS_SETTINGS.has(key)) change.sail = true;
    if (key === "providers") change.providers = true;
    if (key === "reviewMaxRounds") change.reviewLimit = true;
    // An automation that names one switched off says so.
    if (key === SKILLS_OFF_KEY) change.skills = change.sail = true;
    if (key === "reviewSkill" || key === "planSkill") change.prompts = true;
    if (key === SAIL_PAUSED_KEY && value !== true && server.settings.get(key) === true) {
      change.lifted = true;
      switched();
    }
  };
  const settings: SettingsRepo = {
    all: () =>
      new Map([
        ...[...own.settings.all()].filter(([key]) => !isServersSetting(key)),
        ...[...server.settings.all()].filter(([key]) => isServersSetting(key)),
      ]),
    get: (key) => (isServersSetting(key) ? server : own).settings.get(key),
    set(key, value) {
      if (!isServersSetting(key)) return own.settings.set(key, value);
      noteSetting(key, value);
      server.settings.set(key, value);
    },
    delete(key) {
      if (!isServersSetting(key)) return own.settings.delete(key);
      noteSetting(key, undefined);
      server.settings.delete(key);
    },
  };

  /** Notes a write of an automation's switch for every project, and returns the row it replaces. */
  const noteSwitch = (automation: string): SailSetting | null => {
    const change = changing();
    change.sail = true;
    // Its settings may name a skill.
    change.prompts = true;
    const before = server.sailSettings.forScope("board", null).find((s) => s.automation === automation) ?? null;
    if (!change.switched.has(automation)) change.switched.set(automation, before);
    return before;
  };
  const sailSettings: SailSettingsRepo = {
    // In the order one table has them: board rows sort before those of epics and projects.
    all: () => [...server.sailSettings.all(), ...own.sailSettings.all().filter((s) => s.scopeKind !== "board")],
    forScope: (kind, id) => (kind === "board" ? server : own).sailSettings.forScope(kind, id),
    upsert(setting) {
      if (setting.scopeKind !== "board") return own.sailSettings.upsert(setting);
      const before = noteSwitch(setting.automation);
      // Going from Preview to On starts it too (`SailService.setScope`); an edit of its settings doesn't.
      if (isOnMode(setting.mode) && setting.mode !== before?.mode) switched();
      server.sailSettings.upsert(setting);
    },
    delete(kind, id, automation) {
      if (kind !== "board") return own.sailSettings.delete(kind, id, automation);
      noteSwitch(automation);
      server.sailSettings.delete(kind, id, automation);
    },
    deleteAll: (automation) => own.sailSettings.deleteAll(automation),
  };

  const automations = (): SailCustomRepo => {
    const change = changing();
    change.sail = true;
    change.automations = true;
    change.prompts = true;
    return server.sailCustom;
  };
  const sailCustom: SailCustomRepo = {
    get: (id) => server.sailCustom.get(id),
    all: () => server.sailCustom.all(),
    byName: (name) => server.sailCustom.byName(name),
    insert: (custom) => automations().insert(custom),
    update: (custom) => automations().update(custom),
    delete(id) {
      automations().delete(id);
      // The server's trigger clears its switch for every project, and can't see this board's own for it.
      own.sailSettings.deleteAll(customAutomationKey(id));
    },
    giveMachine(from, to) {
      // Counted as a change only when something names it: a pin, or one an agent asked for, alone or in a list.
      const names = (runOn: string | null | undefined) => !!runOn && withMachineReplaced(runOn, from, to) !== runOn;
      if (server.sailCustom.all().some((custom) => names(custom.machineId) || names(custom.proposal?.machineId))) {
        automations().giveMachine(from, to);
      }
    },
  };

  const skillsRepo = (): SkillsRepo => {
    const change = changing();
    change.skills = true;
    change.prompts = true;
    return server.skills;
  };
  const skills: SkillsRepo = {
    all: () => server.skills.all(),
    get: (name) => server.skills.get(name),
    put: (skill) => skillsRepo().put(skill),
    delete: (name) => skillsRepo().delete(name),
    forgetAutomation: (automationId) => skillsRepo().forgetAutomation(automationId),
  };

  return {
    ...own,
    changes: Object.assign(
      () => {
        const [board, shared] = [own.changes(), server.changes()];
        return board === null || shared === null ? null : `${board}/${shared}`;
      },
      {
        quietly: own.changes.quietly,
        quietlyFor: own.changes.quietlyFor,
        mark: () => {
          const [board, shared] = [own.changes.mark(), server.changes()];
          return board === null || shared === null ? null : { ...board, rest: `${board.rest}/${shared}` };
        },
        everyRow: own.changes.everyRow,
        tasksSince: own.changes.tasksSince,
      },
    ),
    settings,
    sailSettings,
    sailCustom,
    skills,
    fleet: {
      ...own.fleet,
      give(from, to) {
        const changed = own.fleet.give(from, to);
        // Every board gives what is its own; the first of them, what they share.
        sailCustom.giveMachine(from, to);
        return changed;
      },
    },
  };
}
