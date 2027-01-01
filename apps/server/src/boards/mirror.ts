import { openDatabase, transaction } from "../db/database.ts";
import { createDevicesRepo, type DeviceRecord } from "../db/repos/devices.ts";
import { createSettingsRepo } from "../db/repos/settings.ts";
import { createSql } from "../db/repos/sql.ts";
import { messageOf, type Logger } from "../integrations/util.ts";
import { SERVER_COPY_KEY, TIME_ZONE_CHANGED_KEY } from "../services/settings.ts";
import type { SettingKey } from "../services/settingOwners.ts";
import { TIME_ZONE_KEY } from "../services/timeZone.ts";
import type { ServerStore } from "./store.ts";

// The copy of what is the server's in the first board's database, where versions from before there were several boards
// keep it (ADR 0033). Going back to one of those signs nobody out and loses no device, and what it changed comes along
// when this version starts again: the copy notes what it held, so a start can tell an older version's change from a
// change here that never reached the copy.

/**
 * The settings that describe the process or this computer, so every board here goes by one of each. `hostedRunner` is an
 * older version's (whether its board ran tasks for another board), kept so going back to one keeps it.
 */
export const SERVER_SETTINGS = [TIME_ZONE_KEY, TIME_ZONE_CHANGED_KEY, "hostedRunner"] as const;

/** In the server's settings: set once the first board's have been taken over. */
const TAKEN_OVER_KEY = "takenOver";

/** What the last copy held, in the first board's settings. An older version keeps it without knowing it. */
interface Held {
  devices: Array<Pick<DeviceRecord, "id" | "name" | "expiresAt">>;
  settings: Record<string, unknown>;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const reposAt = (dbPath: string) => {
  const db = openDatabase(dbPath);
  const sql = createSql(db);
  return {
    db,
    devices: createDevicesRepo(sql),
    settings: createSettingsRepo<SettingKey | (typeof SERVER_SETTINGS)[number]>(sql),
  };
};

/**
 * Takes in what the first board's database has that the server's lacks: everything the first time, and after that what an
 * older version changed since the last copy. Throws when the database can't be read, which its board then says.
 */
export function takeIn(store: ServerStore, first: { id: string; dbPath: string }): void {
  const { db, devices, settings } = reposAt(first.dbPath);
  try {
    const held = (settings.get(SERVER_COPY_KEY) ?? null) as Held | null;
    const before = store.settings.get(TAKEN_OVER_KEY) === true;
    // A board brought back from a backup: what it has of the server's says nothing.
    if (before && !held) return;
    const base = new Map((before ? held!.devices : []).map((d) => [d.id, d]));
    const theirs = devices.list();
    store.write(() => {
      for (const device of theirs) {
        const ours = store.devices.get(device.id);
        const then = base.get(device.id);
        if (!ours) {
          // Known at the last copy and gone here: revoked here, just before this server stopped.
          if (!then) store.devices.add({ ...device, boardId: device.kind === "runner" ? first.id : null });
          continue;
        }
        if (!then) continue;
        if (device.name !== then.name) store.devices.rename(device.id, device.name);
        if (device.expiresAt === null && then.expiresAt !== null) store.devices.clearExpiry(device.id);
        if (device.lastUsedAt && device.lastUsedAt > (ours.lastUsedAt ?? "")) {
          store.devices.touch(device.id, device.lastUsedAt);
        }
      }
      const kept = new Set(theirs.map((d) => d.id));
      for (const id of base.keys()) if (!kept.has(id)) store.devices.delete(id);
      for (const key of SERVER_SETTINGS) {
        const value = settings.get(key);
        if (before && same(value, held!.settings[key])) continue;
        if (value === undefined) store.settings.delete(key);
        else store.settings.set(key, value);
      }
      store.settings.set(TAKEN_OVER_KEY, true);
    });
  } finally {
    db.close();
  }
}

/** Writes the copy: the devices that aren't another board's machines, and the settings. */
function writeCopy(store: ServerStore, first: { id: string; dbPath: string }): void {
  const { db, devices, settings } = reposAt(first.dbPath);
  try {
    // A board's own table takes no command line's (ADR 0061): no version that reads the copy knows of them.
    const ours = store.devices.list().filter((d) => d.kind !== "cli" && (d.boardId === null || d.boardId === first.id));
    transaction(db, () => {
      for (const { id } of devices.list()) devices.delete(id);
      for (const device of ours) devices.add(device);
      const held: Held = {
        devices: ours.map(({ id, name, expiresAt }) => ({ id, name, expiresAt })),
        settings: {},
      };
      for (const key of SERVER_SETTINGS) {
        const value = store.settings.get(key);
        if (value === undefined) settings.delete(key);
        else {
          settings.set(key, value);
          held.settings[key] = value;
        }
      }
      settings.set(SERVER_COPY_KEY, held);
    });
  } finally {
    db.close();
  }
}

export interface Mirror {
  /** Something of the server's changed. The copy follows in a moment, outside the write that changed it. */
  changed(): void;
  /** Writes what waits, now: as the server stops, and before the first board's files go. */
  flush(): void;
  /** Before the server's own database closes: what still waits is left to the next start. */
  stop(): void;
}

/** Keeps the copy up to date. `first` is null once the first board is gone, and then there is nothing to keep. */
export function createMirror(
  store: ServerStore,
  first: () => { id: string; dbPath: string } | null,
  log: Logger = console,
): Mirror {
  let waiting: NodeJS.Immediate | null = null;
  /** What the last copy held, but for when a device was last used: that alone isn't worth a write a minute. */
  let last: string | null = null;
  let failed = false;
  let stopped = false;

  const now = (): string =>
    JSON.stringify([
      store.devices.list().map(({ lastUsedAt: _lastUsedAt, ...device }) => device),
      SERVER_SETTINGS.map((key) => store.settings.get(key) ?? null),
    ]);

  const flush = (): void => {
    if (waiting) clearImmediate(waiting);
    waiting = null;
    const board = first();
    if (!board) return;
    const next = now();
    if (next === last) return;
    try {
      writeCopy(store, board);
      last = next;
      failed = false;
    } catch (error) {
      // The server's own is what counts. A later change, or the next start, tries again.
      if (!failed) log.warn(`[boards] couldn't update the first board's copy of the devices: ${messageOf(error)}`);
      failed = true;
    }
  };

  return {
    changed() {
      if (!stopped) waiting ??= setImmediate(flush);
    },
    flush,
    stop() {
      stopped = true;
      if (waiting) clearImmediate(waiting);
      waiting = null;
    },
  };
}
