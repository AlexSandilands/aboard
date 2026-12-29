import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BRAND, PASSKEY_NEW_PATH, type ServerMoveManifest, type ServerMoveSecrets } from "@repo/contracts";
import { BOARD_DB_FILE, SERVER_DB_FILE } from "../boards/onDisk.ts";
import { openServerStore } from "../boards/store.ts";
import { openDatabase } from "../db/database.ts";
import type { ServerMoveRecord } from "../db/repos/serverMoves.ts";
import { AppError } from "../errors.ts";
import { BOARD_SECRETS_SALT, SERVER_SECRETS_SALT, sealSecret } from "../services/access/secrets.ts";
import { createPasskeysService } from "../services/access/passkeys.ts";
import { SERVER_DATA_ITEMS, serverMoveDir } from "./snapshot.ts";

// The new Cortex's copy, from whole files to the data it runs on (ADR 0043): checked in a folder apart, made this
// host's (its secrets sealed again, its own row of the move), then put in place of the data in use as the server starts
// again. Every step can be done again after a crash.

/** The data dir the copy is put together in. */
export const stagedDir = (homeDir: string, moveId: string): string => join(serverMoveDir(homeDir, moveId), "staged");
/** Where the data the copy replaced is kept, until the move is over. */
export const replacedDir = (homeDir: string, moveId: string): string => join(serverMoveDir(homeDir, moveId), "before");

const count = (db: DatabaseSync, sql: string): number => (db.prepare(sql).get() as { n: number }).n;

function integrity(path: string, name: string): void {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
    if (rows.length !== 1 || rows[0]!.integrity_check !== "ok") {
      throw new AppError("VALIDATION", `${name} arrived damaged: ${rows.map((r) => r.integrity_check).join("; ")}`);
    }
  } finally {
    db.close();
  }
}

/**
 * Checks the copy put together in `staged` against its manifest: each database whole, the boards and devices it says,
 * and each board's tasks and projects. Every board's database is opened once, which brings it to this version's
 * schema, so a copy that can't run fails here, before anything is let go.
 */
export function checkStaged(staged: string, manifest: ServerMoveManifest): void {
  for (const file of manifest.files.filter((f) => f.kind === "database")) integrity(join(staged, file.path), file.path);
  const serverPath = join(staged, SERVER_DB_FILE);
  if (!existsSync(serverPath)) throw new AppError("VALIDATION", "The copy has no list of boards");
  const server = new DatabaseSync(serverPath, { readOnly: true });
  try {
    const devices = count(server, "SELECT count(*) AS n FROM devices");
    const machines = count(server, "SELECT count(*) AS n FROM machines");
    if (devices !== manifest.counts.devices || machines !== manifest.counts.machines) {
      throw new AppError(
        "VALIDATION",
        `The copy has ${devices} devices and ${machines} machines, not the ${manifest.counts.devices} and ${manifest.counts.machines} sent`,
      );
    }
    const listed = new Set((server.prepare("SELECT id FROM boards").all() as Array<{ id: string }>).map((b) => b.id));
    const unlisted = manifest.boards.filter((b) => !listed.has(b.id));
    if (unlisted.length > 0) {
      throw new AppError(
        "VALIDATION",
        `The copy's list of boards is missing ${unlisted.map((b) => b.name).join(", ")}`,
      );
    }
  } finally {
    server.close();
  }
  const databases = new Set(manifest.files.filter((f) => f.kind === "database").map((f) => f.path));
  for (const board of manifest.boards) {
    const path = join(staged, board.database);
    // Only a database that was sent and checked above: nothing else is opened, migrated or written into.
    if (!databases.has(board.database) || !existsSync(path)) {
      throw new AppError("VALIDATION", `The copy has no database for the board "${board.name}"`);
    }
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const tasks = count(db, "SELECT count(*) AS n FROM tasks");
      const projects = count(db, "SELECT count(*) AS n FROM projects");
      if (tasks !== board.tasks || projects !== board.projects) {
        throw new AppError(
          "VALIDATION",
          `The board "${board.name}" arrived with ${tasks} tasks and ${projects} projects, not ${board.tasks} and ${board.projects}`,
        );
      }
    } finally {
      db.close();
    }
    openDatabase(path).close();
  }
}

/**
 * The credentials of people that came with the copy (`devices` but the machines', and `passkeys`): a roll back shuts
 * them out of the copy left here, which keeps only what was made on this host (docs/features/server-moves.md).
 */
export interface CopiedCredentials {
  devices: string[];
  passkeys: string[];
}

/**
 * Makes the checked copy this host's: its secrets sealed again under this host's cookie secret, the moves it brought
 * forgotten and this move's row in their place, and, moving to passkey sign-in, a setup link for the owner. Returns the
 * link's code, or null.
 */
export function prepareStaged(
  staged: string,
  manifest: ServerMoveManifest,
  {
    move,
    secrets,
    cookieSecret,
    passkeySetup,
    from,
    to,
    now,
  }: {
    /**
     * This move as the new Cortex keeps it once it runs on the copy, given the passkey setup code (or null) and the
     * credentials that came with the copy.
     */
    move: (setupCode: string | null, copied: CopiedCredentials) => ServerMoveRecord;
    secrets: ServerMoveSecrets | null;
    cookieSecret: string;
    passkeySetup: boolean;
    /** The old host's address and the new one's: a passkey belongs to its host name (its RP ID). */
    from: string;
    to: string;
    now: Date;
  },
): string | null {
  const store = openServerStore(join(staged, SERVER_DB_FILE));
  let code: string | null = null;
  try {
    // Before the setup code, which is this host's own.
    const copied: CopiedCredentials = {
      devices: store.devices
        .list()
        .filter((d) => d.kind !== "runner")
        .map((d) => d.id),
      passkeys: store.passkeys.list().map((p) => p.id),
    };
    // The old host's passkeys can't sign in at another host name. Left, they would count as keys: the sign-in page
    // would show no setup instructions, and the owner could remove the only one that works here.
    if (URL.parse(from)?.hostname !== URL.parse(to)?.hostname) store.write(() => store.passkeys.removeAll());
    if (passkeySetup) {
      code = createPasskeysService({ server: store, now: () => now }, { rpName: BRAND.name }).issueSetupCode();
    }
    const record = move(code, copied);
    store.write(() => {
      // The old Cortex's own side of this move, and any earlier move it remembered, aren't this host's to act on.
      store.serverMoves.clear();
      store.serverMoves.put(record);
      // The old host's browsers have no cookie for this address, so none of them counts as able to manage this Cortex:
      // the first to sign in here gets that (ADR 0051). One at the same address counts again once it comes back.
      store.devices.markSessionsMoved();
      if (secrets) {
        for (const [name, value] of Object.entries(secrets.server)) {
          store.secrets.set(name, sealSecret(cookieSecret, SERVER_SECRETS_SALT, name, value), now.toISOString());
        }
      }
    });
  } finally {
    store.close();
  }
  for (const board of manifest.boards) {
    const values = secrets?.boards[board.id];
    if (!values || Object.keys(values).length === 0) continue;
    const db = openDatabase(join(staged, board.database));
    try {
      const put = db.prepare(
        `INSERT INTO secrets (name, sealed, created_at) VALUES (?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET sealed = excluded.sealed, created_at = excluded.created_at`,
      );
      for (const [name, value] of Object.entries(values)) {
        put.run(name, sealSecret(cookieSecret, BOARD_SECRETS_SALT, name, value), now.toISOString());
      }
    } finally {
      db.close();
    }
  }
  return code;
}

/** The passkey setup link for a code, at the new Cortex's address. The code goes after `#`, so no log sees it. */
export const setupLinkOf = (address: string, code: string): string => `${address}${PASSKEY_NEW_PATH}#code=${code}`;

// --- The switch ---

/**
 * What Litestream keeps of each database beside it, on a Cortex with a bucket: it belongs to the data in use, so it goes
 * aside with it. The boards' folders take theirs along.
 */
const LITESTREAM_STATE = [`.${SERVER_DB_FILE}-litestream`, `.${BOARD_DB_FILE}-litestream`] as const;

/** In the data dir while a switch is under way: which move, and how far it got. */
const SWITCH_FILE = "server-move-switch.json";

interface SwitchMarker {
  moveId: string;
  /** `out`: the data in use is being put aside. `in`: the copy is being put in its place. */
  step: "out" | "in";
}

/** Asks for the copy of `moveId` to take the place of the data in use, the next time the server starts. */
export function requestSwitch(homeDir: string, moveId: string): void {
  if (!existsSync(stagedDir(homeDir, moveId))) throw new AppError("CONFLICT", "The copy isn't there to switch to");
  writeMarker(homeDir, { moveId, step: "out" });
}

/** Whether a copy was asked to take the place of the data here, and hasn't yet. */
export const switchAsked = (homeDir: string): boolean => existsSync(join(homeDir, SWITCH_FILE));

function writeMarker(homeDir: string, marker: SwitchMarker): void {
  const path = join(homeDir, SWITCH_FILE);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(marker)}\n`);
  renameSync(`${path}.tmp`, path);
}

/**
 * Puts the copy in place of the data in use, before the server opens anything: the data in use goes into the move's
 * `before` folder, then the copy's files take its place. Run again after a crash, it carries on where it stopped. On a
 * Cortex with a bucket the image's entrypoint runs it, before Litestream opens the databases it would replace.
 * Returns the move it switched to, or null when none was waiting.
 */
export function applySwitch(homeDir: string): string | null {
  const path = join(homeDir, SWITCH_FILE);
  if (!existsSync(path)) return null;
  const marker = JSON.parse(readFileSync(path, "utf8")) as SwitchMarker;
  const staged = stagedDir(homeDir, marker.moveId);
  const before = replacedDir(homeDir, marker.moveId);
  if (marker.step === "out") {
    mkdirSync(before, { recursive: true });
    for (const item of [...SERVER_DATA_ITEMS, ...LITESTREAM_STATE]) {
      const from = join(homeDir, item);
      if (!existsSync(from)) continue;
      rmSync(join(before, item), { recursive: true, force: true });
      renameSync(from, join(before, item));
    }
    writeMarker(homeDir, { ...marker, step: "in" });
  }
  for (const item of SERVER_DATA_ITEMS) {
    const from = join(staged, item);
    if (existsSync(from)) renameSync(from, join(homeDir, item));
  }
  rmSync(path, { force: true });
  return marker.moveId;
}
