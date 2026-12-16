import { transaction, type Db } from "../db/database.ts";
import { createBoardsRepo, type BoardsRepo } from "../db/repos/boards.ts";
import { createConnectorAccessRepo, type ConnectorAccessRepo } from "../db/repos/connectorAccess.ts";
import { createPasskeysRepo } from "../db/repos/passkeys.ts";
import { createDevicesRepo, type DevicesRepo } from "../db/repos/devices.ts";
import { createMovesRepo, type MovesRepo } from "../db/repos/moves.ts";
import { createProjectMovesRepo, type ProjectMovesRepo } from "../db/repos/projectMoves.ts";
import { createSecretsRepo } from "../db/repos/secrets.ts";
import { createServerMovesRepo, type ServerMovesRepo } from "../db/repos/serverMoves.ts";
import { createServerMachinesRepo, type ServerMachinesRepo } from "../db/repos/serverMachines.ts";
import { createSettingsRepo, type SettingsRepo } from "../db/repos/settings.ts";
import { createSql } from "../db/repos/sql.ts";
import { openServerDatabase } from "../db/serverDatabase.ts";
import type { ServerData } from "../services/core.ts";

/** The server's own database (ADR 0033): its boards, the devices that may use them, and the settings they share. */
export interface ServerStore extends ServerData {
  db: Db;
  boards: BoardsRepo;
  devices: DevicesRepo;
  connectors: ConnectorAccessRepo;
  settings: SettingsRepo;
  /** The machines connected to the server, which work for all of its boards (ADR 0038). */
  machines: ServerMachinesRepo;
  /** Moves of a board to or from another server (ADR 0037). */
  moves: MovesRepo;
  /** Moves of a project between two boards here (ADR 0040). */
  projectMoves: ProjectMovesRepo;
  /** Moves of the whole server to or from another host (ADR 0043). */
  serverMoves: ServerMovesRepo;
  /** Runs `hook` after every write that has committed. */
  onWrite(hook: () => void): void;
  close(): void;
}

export function openServerStore(path: string): ServerStore {
  const db = openServerDatabase(path);
  const sql = createSql(db);
  const hooks: Array<() => void> = [];
  return {
    db,
    boards: createBoardsRepo(sql),
    devices: createDevicesRepo(sql, { inServer: true }),
    connectors: createConnectorAccessRepo(sql),
    passkeys: createPasskeysRepo(sql),
    settings: createSettingsRepo(sql),
    secrets: createSecretsRepo(sql),
    machines: createServerMachinesRepo(sql),
    moves: createMovesRepo(sql),
    projectMoves: createProjectMovesRepo(sql),
    serverMoves: createServerMovesRepo(sql),
    write(fn) {
      const result = transaction(db, fn);
      for (const hook of hooks) hook();
      return result;
    },
    onWrite: (hook) => void hooks.push(hook),
    close: () => db.close(),
  };
}
