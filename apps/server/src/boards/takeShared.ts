import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  builtinSkills,
  customAutomationKey,
  SKILLS_SYNC_MAX,
  type CustomAutomation,
  type SailSetting,
} from "@repo/contracts";
import { openDatabase, transaction, type Db } from "../db/database.ts";
import { createRepos, type Repos } from "../db/repos/index.ts";
import { createSettingsRepo } from "../db/repos/settings.ts";
import { createSql } from "../db/repos/sql.ts";
import { messageOf, type Logger } from "../integrations/util.ts";
import { replaceSharedRows, sharedRowsOf } from "../services/backup/shared.ts";
import { SAIL_LAST_PLACES_KEY, SKILLS_OFF_KEY } from "../services/sailKeys.ts";
import { SHARED_SETTINGS } from "../services/settingOwners.ts";
import { switchesFollowed } from "../services/sharedRepos.ts";
import { addPlaces, switchHistory, type LastPlaces } from "../services/switchHistory.ts";
import { SERVER_DB_FILE } from "./onDisk.ts";
import type { ServerStore } from "./store.ts";

// How a board's own settings become the ones every board shares (ADR 0050): once, as a server from before there was one
// set starts on this version, and as boards are brought in from another.

/** In the server's settings: set once it has the settings every board shares. */
const SHARED_KEY = "settingsShared";

type Server = Pick<ServerStore, "db" | "settings" | "sailCustom" | "skills" | "write">;

/**
 * Makes the settings, Sail's switches for every project, the custom automations and the skills in `board`'s database
 * those of every board, in place of the server's. That board carries on where it was; every other starts afresh with
 * them, as it does with an automation another board switches on.
 */
export function takeShared(store: Server, board: Db): void {
  store.write(() => {
    replaceSharedRows(store.db, sharedRowsOf(board), SHARED_SETTINGS);
    store.settings.set(SHARED_KEY, true);
    const switches = switchesFollowed(createSettingsRepo(createSql(board)), store.settings);
    switches.switched();
    transaction(board, () => switches.note());
  });
}

/** Whether anyone has set anything the boards share: a new server has an empty list of providers and no more. */
export function sharedIsSet(store: Pick<Server, "db">): boolean {
  const { settings, sail_settings, sail_custom, skills } = sharedRowsOf(store.db);
  return (
    sail_settings.length + sail_custom.length + skills.length > 0 ||
    settings.some(
      ({ key, value_json }) =>
        SHARED_SETTINGS.includes(String(key)) &&
        value_json !== "[]" &&
        // Kept by the server itself, of automations that may be gone.
        key !== SAIL_LAST_PLACES_KEY,
    )
  );
}

const offIn = (settings: Pick<Repos["settings"], "get">): string[] =>
  (settings.get(SKILLS_OFF_KEY) as string[] | undefined) ?? [];

const lastPlacesIn = (settings: Pick<Repos["settings"], "get">): Record<string, LastPlaces> =>
  (settings.get(SAIL_LAST_PLACES_KEY) as Record<string, LastPlaces> | undefined) ?? {};

/**
 * Where an automation a board brings was last on, as its server noted it, or by its switches. For every project is
 * nowhere here: that switch stays behind, and what is left to go by would be where it was on before.
 */
function broughtPlaces(repos: Repos, custom: CustomAutomation, rows: readonly SailSetting[]): LastPlaces | null {
  const noted = lastPlacesIn(repos.settings)[customAutomationKey(custom.id)];
  if (noted) return noted;
  const last = switchHistory(repos).lastOn(custom, rows);
  if (!last) return null;
  const everywhere = last.by.some((row) => row.scopeKind === "board");
  return { mode: last.mode, places: everywhere ? [] : last.by.map((row) => row.scopeId!) };
}

/**
 * Adds what a board brought to a server that has its settings already: the custom automations and the skills whose names
 * aren't taken, with the automations switched off, on that board's projects and epics too. `added` has the ids of those
 * the boards brought with it added before it, and gets its own: boards of one server bring the same ones, and each has
 * switches of its own for them.
 */
export function addShared(store: Server, board: Db, added: Set<string>): void {
  const repos = createRepos(board);
  store.write(() => {
    const places = lastPlacesIn(store.settings);
    for (const custom of repos.sailCustom.all()) {
      const key = customAutomationKey(custom.id);
      if (!added.has(custom.id)) {
        if (store.sailCustom.get(custom.id) || store.sailCustom.byName(custom.name)) continue;
        store.sailCustom.insert(custom);
        added.add(custom.id);
        // What is noted under its id is of a time this server had it before, and deleted it.
        delete places[key];
      }
      const rows = repos.sailSettings.all().filter((row) => row.automation === key);
      const last = broughtPlaces(repos, custom, rows);
      if (last) places[key] = addPlaces(places[key], last);
      transaction(board, () => {
        for (const row of rows) if (row.scopeKind !== "board") repos.sailSettings.upsert({ ...row, mode: "off" });
      });
    }
    store.settings.set(SAIL_LAST_PLACES_KEY, places);
    const names = new Set([...builtinSkills(), ...store.skills.all()].map((skill) => skill.name.toLowerCase()));
    for (const skill of repos.skills.all()) {
      if (names.has(skill.name.toLowerCase()) || names.size >= SKILLS_SYNC_MAX) continue;
      names.add(skill.name.toLowerCase());
      const by = skill.automationId && store.sailCustom.get(skill.automationId) ? skill.automationId : null;
      // Built-in ones have no row, and a row says when it was written.
      const source = skill.source as "user" | "automation";
      store.skills.put({ ...skill, source, automationId: by, updatedAt: skill.updatedAt! });
      if (offIn(repos.settings).includes(skill.name)) {
        store.settings.set(SKILLS_OFF_KEY, [...offIn(store.settings), skill.name].sort());
      }
    }
  });
}

/**
 * The once: a server that has no settings for every board yet takes those of the first of `boards` that can be read. The
 * others' stay where they are, in their databases, and nothing reads them any more.
 */
export function cutOver(
  store: Server,
  boards: ReadonlyArray<{ name: string; dbPath: string }>,
  log: Pick<Logger, "warn">,
): void {
  if (store.settings.get(SHARED_KEY) === true) return;
  for (const { name, dbPath } of boards) {
    // Opening a database makes one: a board whose file is missing has to stay without, and say so.
    if (!existsSync(dbPath)) continue;
    let db: Db | null = null;
    try {
      db = openDatabase(dbPath);
      takeShared(store, db);
      return;
    } catch (error) {
      log.warn(`[boards] couldn't take the settings of ${name} for every board: ${messageOf(error)}`);
    } finally {
      db?.close();
    }
  }
  // None to take from: a server in memory, whose board begins with the defaults.
  if (boards.length === 0) store.write(() => store.settings.set(SHARED_KEY, true));
}

/**
 * The server's database in a data dir, for a command that runs beside the server: null when it has no settings for every
 * board yet, which are the board's own until the server starts. The caller closes it.
 */
export function openShared(dataDir: string, options: { readOnly: boolean }): Db | null {
  const path = join(dataDir, SERVER_DB_FILE);
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, options);
  try {
    if (createSettingsRepo(createSql(db)).get(SHARED_KEY) === true) return db;
  } catch {
    // From before the server had settings.
  }
  db.close();
  return null;
}
