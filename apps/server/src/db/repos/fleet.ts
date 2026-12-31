import { MachineKind, OwnSailLimits, MachineLogin, MachineRoute, withMachineReplaced } from "@repo/contracts";
import { z } from "zod";
import { parseJson } from "../database.ts";
import { createSailCustomRepo } from "./sailCustom.ts";
import type { Changes } from "./changes.ts";
import type { Sql } from "./sql.ts";

/** A connected machine as stored: who it is, how to reach it, and what it last said of itself. */
export interface MachineRecord {
  id: string;
  instanceId: string;
  name: string;
  prefix: string;
  prefixFixed: boolean;
  routes: MachineRoute[];
  version: string | null;
  protocolVersion: number | null;
  platform: string | null;
  logins: MachineLogin[] | null;
  lastSeenAt: string | null;
  /** Since when the board counts it as disconnected; null while it is in contact. */
  disconnectedAt: string | null;
  /** What the user says of it, for whoever picks one; null without. */
  note: string | null;
  /** The zone its clock goes by, as it last said; null from one that hasn't. */
  timeZone: string | null;
  /** Laptop, desktop or server, as it last said; null from one that hasn't. */
  kind: MachineKind | null;
  /**
   * When a new install took this machine's place (replacements.ts); null without one. The record is the live machine
   * either way, as the new install's own is deleted: never leave one out for it.
   */
  replacedAt: string | null;
  createdAt: string;
}

interface MachineRow {
  id: string;
  instance_id: string;
  name: string;
  prefix: string;
  prefix_fixed: number;
  routes_json: string;
  version: string | null;
  protocol_version: number | null;
  platform: string | null;
  logins_json: string | null;
  last_seen_at: string | null;
  disconnected_at: string | null;
  note: string | null;
  time_zone: string | null;
  kind: string | null;
  replaced_at: string | null;
  created_at: string;
}

/** Where a machine's id is kept for as long as what it is kept on. Its holds and edits aren't: a machine without any. */
const NAMES_A_MACHINE = [
  // The machine a project with no repository is keyed by: a new install of it has the same folders. Before run_on, so
  // a project whose folder stays behind (give) keeps both on the old machine.
  ["projects", "machine_id"],
  ["projects", "run_on"],
  ["tasks", "run_on"],
  ["tasks", "ran_on_machine_id"],
  ["sail_runs", "machine_id"],
  ["sail_runs", "unreachable_machine_id"],
  ["sail_runs", "sent_to_id"],
  ["sail_runs", "ran_on_id"],
  ["sail_machines", "machine_id"],
  ["sail_work", "machine_id"],
  ["session_usage", "machine_id"],
  ["machine_commits", "machine_id"],
  ["lost_holds", "machine_id"],
  ["machine_picks", "machine_id"],
  // Where each project is on it: a new install of it has the same folders. One `to` has already keeps its own.
  ["project_folders", "machine_id"],
] as const;

/**
 * The routes of a machine this version knows. Another kind is left out: an SSH tunnel or the runner's own address,
 * which boards no longer use (machines connect by themselves, ADR 0027), or one a later version wrote.
 */
export function routesOf(json: string): MachineRoute[] {
  const routes: unknown = parseJson(json);
  if (!Array.isArray(routes)) return [];
  return routes.flatMap((route: unknown) => {
    const known = MachineRoute.safeParse(route);
    return known.success ? [known.data] : [];
  });
}
const Logins = z.array(MachineLogin);

const recordOf = (r: MachineRow, { routes, logins }: Pick<MachineRecord, "routes" | "logins">): MachineRecord => ({
  id: r.id,
  instanceId: r.instance_id,
  name: r.name,
  prefix: r.prefix,
  prefixFixed: r.prefix_fixed === 1,
  routes,
  version: r.version,
  protocolVersion: r.protocol_version,
  platform: r.platform,
  logins,
  lastSeenAt: r.last_seen_at,
  disconnectedAt: r.disconnected_at,
  note: r.note,
  timeZone: r.time_zone,
  kind: MachineKind.safeParse(r.kind).data ?? null,
  replacedAt: r.replaced_at,
  createdAt: r.created_at,
});

const rowOf = (m: MachineRecord): MachineRow => ({
  id: m.id,
  instance_id: m.instanceId,
  name: m.name,
  prefix: m.prefix,
  prefix_fixed: m.prefixFixed ? 1 : 0,
  routes_json: JSON.stringify(m.routes),
  version: m.version,
  protocol_version: m.protocolVersion,
  platform: m.platform,
  logins_json: m.logins === null ? null : JSON.stringify(m.logins),
  last_seen_at: m.lastSeenAt,
  disconnected_at: m.disconnectedAt,
  note: m.note,
  time_zone: m.timeZone,
  kind: m.kind,
  replaced_at: m.replacedAt,
  created_at: m.createdAt,
});

/** Typed access to the machines a board is connected to. */
export function createFleetRepo(sql: Sql, changes: Changes) {
  const custom = createSailCustomRepo(sql);
  /** Each machine's JSON as last parsed: a row is written twice a minute for when it was last heard from alone. */
  const parsed = new Map<
    string,
    Pick<MachineRow, "routes_json" | "logins_json"> & Pick<MachineRecord, "routes" | "logins">
  >();
  const read = (row: MachineRow): MachineRecord => {
    const { id, routes_json, logins_json } = row;
    let json = parsed.get(id);
    if (json?.routes_json !== routes_json || json.logins_json !== logins_json) {
      json = {
        routes_json,
        logins_json,
        routes: routesOf(routes_json),
        logins: logins_json === null ? null : (Logins.safeParse(parseJson(logins_json)).data ?? null),
      };
      parsed.set(id, json);
    }
    return recordOf(row, json);
  };
  /**
   * The machines as they were read last, for as long as nothing is written: everything that shows or picks a machine
   * asks for them, several times for each one that says something, and with many machines that was most of the work.
   */
  let kept: { stamp: string; list: readonly MachineRecord[]; byId: ReadonlyMap<string, MachineRecord> } | null = null;
  const current = () => (kept?.stamp === changes.everyRow() ? kept : null);
  const all = (): readonly MachineRecord[] => {
    const now = current();
    if (now) return now.list;
    const stamp = changes.everyRow();
    const list = sql.all<MachineRow>("SELECT * FROM fleet ORDER BY created_at, rowid").map(read);
    // What a transaction reads may be rolled back, which moves no stamp.
    if (sql.inTransaction()) return list;
    const byId = new Map(list.map((machine) => [machine.id, machine]));
    for (const id of parsed.keys()) if (!byId.has(id)) parsed.delete(id);
    kept = { stamp, list, byId };
    return list;
  };
  /** The same, but for when each was last heard from: that alone is written quietly, so the stamp of changes stands. */
  let known: { stamp: string; list: readonly MachineRecord[] } | null = null;
  const allButSeen = (): readonly MachineRecord[] => {
    const stamp = changes();
    if (stamp === null) return all();
    if (known?.stamp !== stamp) known = { stamp, list: all() };
    return known.list;
  };

  /** Puts `to` in the place of `from` in the lists of machines a column holds, and returns the rows it changed. */
  const giveInLists = (table: string, column: string, from: string, to: string): number[] =>
    sql
      .all<{ rowid: number; runOn: string }>(
        `SELECT rowid, ${column} AS runOn FROM ${table} WHERE ${column} LIKE 'only:%' OR ${column} LIKE 'except:%'`,
      )
      .flatMap(({ rowid, runOn }) => {
        const now = withMachineReplaced(runOn, from, to);
        if (now === runOn) return [];
        sql.run(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`, now, rowid);
        return [rowid];
      });

  return {
    /** The records are shared between callers, so never change one: spread it. */
    all: (): MachineRecord[] => [...all()],
    /**
     * The machines with a `lastSeenAt` that may be old, for what goes by anything else of them: the same list, not to be
     * changed, however many of them check in, which each does twice a minute. Compare it to know whether what was worked
     * out from it still holds.
     */
    allButSeen,
    get(id: string): MachineRecord | null {
      const now = current();
      if (now) return now.byId.get(id) ?? null;
      const row = sql.get<MachineRow>("SELECT * FROM fleet WHERE id = ?", id);
      return row ? read(row) : null;
    },
    byInstance(instanceId: string): MachineRecord | null {
      const now = current();
      if (now) return now.list.find((machine) => machine.instanceId === instanceId) ?? null;
      const row = sql.get<MachineRow>("SELECT * FROM fleet WHERE instance_id = ?", instanceId);
      return row ? read(row) : null;
    },
    insert(machine: MachineRecord): void {
      sql.insert("fleet", { ...rowOf(machine) });
    },
    update(machine: MachineRecord): void {
      sql.update("fleet", { ...rowOf(machine) });
    },
    /** The Sail limits set for the machine; null while it goes by the board's (or for one a later version shaped). */
    sailLimits(id: string): OwnSailLimits | null {
      const row = sql.get<{ v: string | null }>("SELECT sail_limits_json AS v FROM fleet WHERE id = ?", id);
      return OwnSailLimits.safeParse(parseJson(row?.v ?? null)).data ?? null;
    },
    setSailLimits(id: string, limits: OwnSailLimits | null): void {
      sql.run(
        "UPDATE fleet SET sail_limits_json = ? WHERE id = ?",
        limits === null ? null : JSON.stringify(limits),
        id,
      );
    },
    /**
     * What the machine last said of each part of its providers report, as stored (machine_reports). What was kept before
     * a new install took its place is the old one's and is left out. Filtered here, so servers that replaced machines
     * before this need no cleanup.
     */
    reports(id: string): Array<{ part: string; json: string }> {
      return sql
        .all<{ part: string; report_json: string }>(
          `SELECT r.part, r.report_json FROM machine_reports r JOIN fleet f ON f.id = r.machine_id
           WHERE r.machine_id = ? AND (f.replaced_at IS NULL OR r.read_at >= f.replaced_at)`,
          id,
        )
        .map((r) => ({ part: r.part, json: r.report_json }));
    },
    putReport(id: string, part: string, json: string, readAt: string): void {
      sql.run(
        `INSERT INTO machine_reports (machine_id, part, report_json, read_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(machine_id, part) DO UPDATE SET report_json = excluded.report_json, read_at = excluded.read_at`,
        id,
        part,
        json,
        readAt,
      );
    },
    /** The CLI paths set for the machine from this board, as stored; null while none was set. */
    cliPaths(id: string): unknown {
      const row = sql.get<{ v: string | null }>("SELECT cli_paths_json AS v FROM fleet WHERE id = ?", id);
      return row?.v ? parseJson(row.v) : null;
    },
    setCliPaths(id: string, paths: Record<string, string | null>): void {
      sql.run("UPDATE fleet SET cli_paths_json = ? WHERE id = ?", JSON.stringify(paths), id);
    },
    /**
     * Gives everything that names the machine `from` to `to`, whose own place in a log goes: `from` is what `to` is from
     * now on. `from` itself is left for the caller to delete. Returns the projects and tasks set to run on it, alone or
     * in a list, which now say `to`.
     */
    give(from: string, to: string): { projects: string[]; tasks: string[] } {
      const changed = { projects: [] as string[], tasks: [] as string[] };
      for (const table of ["projects", "tasks"] as const) {
        const own = sql.all<{ id: string }>(`SELECT id FROM ${table} WHERE run_on = ?`, from);
        changed[table].push(...own.map((row) => row.id));
      }
      for (const [table, column] of NAMES_A_MACHINE) {
        // A folder `to` already has a project for keeps the one it has: the old machine's stays, saying so.
        const or = (table === "projects" && column === "machine_id") || table === "project_folders" ? "OR IGNORE " : "";
        const stayed =
          table === "projects" && column === "run_on" ? " AND (machine_id IS NULL OR machine_id <> ?)" : "";
        sql.run(
          `UPDATE ${or}${table} SET ${column} = ? WHERE ${column} = ?${stayed}`,
          to,
          from,
          ...(stayed ? [from] : []),
        );
      }
      // And in the lists of machines a task, a project or an automation may run on (ADR 0054).
      for (const table of ["projects", "tasks"] as const) {
        for (const rowid of giveInLists(table, "run_on", from, to)) {
          changed[table].push(sql.get<{ id: string }>(`SELECT id FROM ${table} WHERE rowid = ?`, rowid)!.id);
        }
      }
      giveInLists("sail_machines", "machine_id", from, to);
      custom.giveMachine(from, to);
      sql.run("DELETE FROM fleet_sync WHERE machine_id = ?", to);
      sql.run("UPDATE fleet_sync SET machine_id = ? WHERE machine_id = ?", to, from);
      return changed;
    },
    /** How many rows went. */
    delete(id: string): number {
      return Number(sql.run("DELETE FROM fleet WHERE id = ?", id).changes);
    },
  };
}
