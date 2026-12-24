import type { SailMode, SailOnMode, SailScopeKind, SailSetting } from "@repo/contracts";
import type { Sql } from "./sql.ts";

interface SettingRow {
  scope_kind: SailScopeKind;
  scope_id: string;
  automation: string;
  mode: SailMode;
  config_json: string;
  updated_at: string;
  last_on_mode: SailOnMode | null;
  last_on_at: string | null;
}

const toSetting = (r: SettingRow): SailSetting => ({
  scopeKind: r.scope_kind,
  // The board scope is stored with an empty id so the primary key covers it.
  scopeId: r.scope_id === "" ? null : r.scope_id,
  automation: r.automation,
  mode: r.mode,
  config: JSON.parse(r.config_json || "{}") as Record<string, unknown>,
  lastOnMode: r.last_on_mode ?? null,
  lastOnAt: r.last_on_at ?? null,
  updatedAt: r.updated_at,
});

/** Typed access to sail_settings: one automation's mode and config at one scope. */
export function createSailSettingsRepo(sql: Sql) {
  return {
    all(): SailSetting[] {
      return sql
        .all<SettingRow>("SELECT * FROM sail_settings ORDER BY scope_kind, scope_id, automation")
        .map(toSetting);
    },
    forScope(kind: SailScopeKind, id: string | null): SailSetting[] {
      return sql
        .all<SettingRow>(
          "SELECT * FROM sail_settings WHERE scope_kind = ? AND scope_id = ? ORDER BY automation",
          kind,
          id ?? "",
        )
        .map(toSetting);
    },
    upsert(s: SailSetting): void {
      sql.run(
        `INSERT INTO sail_settings (scope_kind, scope_id, automation, mode, config_json, updated_at, last_on_mode,
           last_on_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (scope_kind, scope_id, automation)
         DO UPDATE SET mode = excluded.mode, config_json = excluded.config_json, updated_at = excluded.updated_at,
           last_on_mode = excluded.last_on_mode, last_on_at = excluded.last_on_at`,
        s.scopeKind,
        s.scopeId ?? "",
        s.automation,
        s.mode,
        JSON.stringify(s.config),
        s.updatedAt,
        s.lastOnMode ?? null,
        s.lastOnAt ?? null,
      );
    },
    delete(kind: SailScopeKind, id: string | null, automation: string): void {
      sql.run(
        "DELETE FROM sail_settings WHERE scope_kind = ? AND scope_id = ? AND automation = ?",
        kind,
        id ?? "",
        automation,
      );
    },
    /** Every scope's row for it: the automation is gone. */
    deleteAll(automation: string): void {
      sql.run("DELETE FROM sail_settings WHERE automation = ?", automation);
    },
  };
}
export type SailSettingsRepo = ReturnType<typeof createSailSettingsRepo>;
