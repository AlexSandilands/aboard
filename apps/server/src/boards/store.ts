import { openTransaction, transaction } from "../db/database.ts";
import { createBoardsRepo, type BoardsRepo } from "../db/repos/boards.ts";
import { createConnectorAccessRepo } from "../db/repos/connectorAccess.ts";
import { createPasskeysRepo } from "../db/repos/passkeys.ts";
import { createDevicesRepo } from "../db/repos/devices.ts";
import { createCommandRunsRepo, type CommandRunsRepo } from "../db/repos/commandRuns.ts";
import { createProjectMovesRepo, type ProjectMovesRepo } from "../db/repos/projectMoves.ts";
import { createSailCustomRepo } from "../db/repos/sailCustom.ts";
import { changesIn } from "../db/repos/changes.ts";
import { createSailSettingsRepo } from "../db/repos/sailSettings.ts";
import { createSecretsRepo } from "../db/repos/secrets.ts";
import { createServerMovesRepo, type ServerMovesRepo } from "../db/repos/serverMoves.ts";
import { createServerMachinesRepo, type ServerMachinesRepo } from "../db/repos/serverMachines.ts";
import { createSettingsRepo, type SettingsRepo } from "../db/repos/settings.ts";
import { createSkillsRepo } from "../db/repos/skills.ts";
import { createSql } from "../db/repos/sql.ts";
import { openServerDatabase } from "../db/serverDatabase.ts";
import type { ServerData } from "../services/core.ts";

/** The server's own database (ADR 0033): its boards, the devices that may use them, and the settings they share. */
export interface ServerStore extends ServerData {
  /** With what the server notes for itself alone (its boards, a bring), which `settingOwners.ts` doesn't list. */
  settings: SettingsRepo<string>;
  boards: BoardsRepo;
  /** The machines connected to the server, which work for all of its boards (ADR 0038). */
  machines: ServerMachinesRepo;
  /** Moves of a project between two boards here (ADR 0040). */
  projectMoves: ProjectMovesRepo;
  /** Moves of the whole server to or from another host (ADR 0043). */
  serverMoves: ServerMovesRepo;
  /** The commands that changed something, or wait for a yes (ADR 0061). */
  commandRuns: CommandRunsRepo;
  /** Runs `hook` after every write that has committed. */
  onWrite(hook: () => void): void;
  /** Runs `hook` when the devices, or what one may do, changed (`devicesChanged`). */
  onDevicesChanged(hook: () => void): void;
  close(): void;
}

export function openServerStore(path: string): ServerStore {
  const db = openServerDatabase(path);
  const sql = createSql(db);
  const hooks: Array<() => void> = [];
  const deviceHooks: Array<() => void> = [];
  const written = () => {
    for (const hook of hooks) hook();
  };
  return {
    db,
    changes: changesIn(db),
    boards: createBoardsRepo(sql),
    devices: createDevicesRepo(sql, { inServer: true }),
    connectors: createConnectorAccessRepo(sql),
    passkeys: createPasskeysRepo(sql),
    settings: createSettingsRepo<string>(sql),
    sailSettings: createSailSettingsRepo(sql),
    sailCustom: createSailCustomRepo(sql),
    skills: createSkillsRepo(sql),
    secrets: createSecretsRepo(sql),
    machines: createServerMachinesRepo(sql),
    projectMoves: createProjectMovesRepo(sql),
    serverMoves: createServerMovesRepo(sql),
    commandRuns: createCommandRunsRepo(sql),
    write(fn) {
      const result = transaction(db, fn);
      written();
      return result;
    },
    open() {
      const open = openTransaction(db);
      return {
        ...open,
        commit() {
          open.commit();
          written();
        },
      };
    },
    onWrite: (hook) => void hooks.push(hook),
    onDevicesChanged: (hook) => void deviceHooks.push(hook),
    devicesChanged() {
      for (const hook of deviceHooks) hook();
    },
    close: () => db.close(),
  };
}
