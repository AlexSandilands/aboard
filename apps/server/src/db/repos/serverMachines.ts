import { MachineRoute, SailLimits, SailLimitsOverride } from "@repo/contracts";
import { z } from "zod";
import { parseJson } from "../database.ts";
import type { MachineRecord } from "./fleet.ts";
import type { Sql } from "./sql.ts";

/**
 * What of a machine is the server's and the same on every board (ADR 0038). Not its prefix: a board numbers the tasks
 * it hands the machine with one free there, and two boards may each have a machine's tasks with the same one already.
 */
export const SHARED_MACHINE_FIELDS = ["id", "instanceId", "name", "routes", "note", "replacedAt", "createdAt"] as const;

export type SharedMachineFields = Pick<MachineRecord, (typeof SHARED_MACHINE_FIELDS)[number]>;

export const sharedFieldsOf = (record: SharedMachineFields): SharedMachineFields =>
  Object.fromEntries(SHARED_MACHINE_FIELDS.map((key) => [key, record[key]])) as unknown as SharedMachineFields;

/** A machine on the server's list. */
export interface ServerMachineRecord extends SharedMachineFields {
  /** The prefix it was first given, which a board it is new to takes when it is free there. */
  prefix: string;
  /** The id the machine knows the server by. */
  knownAs: string;
}

interface Row {
  id: string;
  instance_id: string;
  name: string;
  prefix: string;
  routes_json: string;
  note: string | null;
  known_as: string;
  replaced_at: string | null;
  created_at: string;
}

const Routes = z.array(MachineRoute);

const recordOf = (r: Row): ServerMachineRecord => ({
  id: r.id,
  instanceId: r.instance_id,
  name: r.name,
  prefix: r.prefix,
  routes: Routes.safeParse(parseJson(r.routes_json)).data ?? [],
  note: r.note,
  knownAs: r.known_as,
  replacedAt: r.replaced_at,
  createdAt: r.created_at,
});

const rowOf = (m: ServerMachineRecord): Row => ({
  id: m.id,
  instance_id: m.instanceId,
  name: m.name,
  prefix: m.prefix,
  routes_json: JSON.stringify(m.routes),
  note: m.note,
  known_as: m.knownAs,
  replaced_at: m.replacedAt,
  created_at: m.createdAt,
});

/** The server's machines, in `server.sqlite`. */
export function createServerMachinesRepo(sql: Sql) {
  return {
    all(): ServerMachineRecord[] {
      return sql.all<Row>("SELECT * FROM machines ORDER BY created_at, rowid").map(recordOf);
    },
    get(id: string): ServerMachineRecord | null {
      const row = sql.get<Row>("SELECT * FROM machines WHERE id = ?", id);
      return row ? recordOf(row) : null;
    },
    byInstance(instanceId: string): ServerMachineRecord | null {
      const row = sql.get<Row>("SELECT * FROM machines WHERE instance_id = ?", instanceId);
      return row ? recordOf(row) : null;
    },
    /** Inserts it, or writes it over the one with its id; the id it knows the server by and its first prefix stay. */
    put(machine: ServerMachineRecord): void {
      const row = rowOf(machine);
      const cols = Object.keys(row) as Array<keyof Row>;
      sql.run(
        `INSERT INTO machines (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
         ON CONFLICT(id) DO UPDATE SET ${cols
           .filter((c) => c !== "id" && c !== "known_as" && c !== "prefix")
           .map((c) => `${c} = excluded.${c}`)
           .join(", ")}`,
        ...cols.map((c) => row[c]),
      );
    },
    /** The id the machine knows the server by: another install took its place, which joined with another board. */
    setKnownAs(id: string, knownAs: string): void {
      sql.run("UPDATE machines SET known_as = ? WHERE id = ?", knownAs, id);
    },
    delete(id: string): void {
      sql.run("DELETE FROM machines WHERE id = ?", id);
    },

    /** The boards the machine doesn't take new work from, and since when. */
    offBoards(machineId: string): Map<string, string> {
      const rows = sql.all<{ board_id: string; off_at: string }>(
        "SELECT board_id, off_at FROM machine_boards WHERE machine_id = ? AND off_at IS NOT NULL",
        machineId,
      );
      return new Map(rows.map((r) => [r.board_id, r.off_at]));
    },
    setOff(machineId: string, boardId: string, at: string | null): void {
      sql.run(
        `INSERT INTO machine_boards (machine_id, board_id, off_at) VALUES (?, ?, ?)
         ON CONFLICT(machine_id, board_id) DO UPDATE SET off_at = excluded.off_at`,
        machineId,
        boardId,
        at,
      );
    },

    /** The limits of the machine for all boards together; null while it has none. */
    sailLimits(machineId: string): SailLimits | null {
      const row = sql.get<{ v: string | null }>("SELECT sail_limits_json AS v FROM machines WHERE id = ?", machineId);
      return SailLimits.safeParse(parseJson(row?.v ?? null)).data ?? null;
    },
    setSailLimits(machineId: string, limits: SailLimits | null): void {
      sql.run(
        "UPDATE machines SET sail_limits_json = ? WHERE id = ?",
        limits === null ? null : JSON.stringify(limits),
        machineId,
      );
    },
    /** A board's own limits on the machine, under the machine's; null while it follows the machine. */
    boardLimits(machineId: string, boardId: string): SailLimitsOverride | null {
      const row = sql.get<{ v: string | null }>(
        "SELECT sail_limits_json AS v FROM machine_boards WHERE machine_id = ? AND board_id = ?",
        machineId,
        boardId,
      );
      return SailLimitsOverride.safeParse(parseJson(row?.v ?? null)).data ?? null;
    },
    setBoardLimits(machineId: string, boardId: string, limits: SailLimitsOverride | null): void {
      sql.run(
        `INSERT INTO machine_boards (machine_id, board_id, sail_limits_json) VALUES (?, ?, ?)
         ON CONFLICT(machine_id, board_id) DO UPDATE SET sail_limits_json = excluded.sail_limits_json`,
        machineId,
        boardId,
        limits === null ? null : JSON.stringify(limits),
      );
    },
    /** What is a board's own on every machine goes with it. */
    forgetBoard(boardId: string): void {
      sql.run("DELETE FROM machine_boards WHERE board_id = ?", boardId);
    },

    /** The boards on the machine's own computer as it last reported them, as JSON, and when; null before any report. */
    boardsReport(machineId: string): { json: unknown; at: string } | null {
      const row = sql.get<{ boards_json: string | null; boards_at: string | null }>(
        "SELECT boards_json, boards_at FROM machines WHERE id = ?",
        machineId,
      );
      return row?.boards_json && row.boards_at ? { json: parseJson(row.boards_json), at: row.boards_at } : null;
    },
    setBoardsReport(machineId: string, report: unknown, at: string): void {
      sql.run("UPDATE machines SET boards_json = ?, boards_at = ? WHERE id = ?", JSON.stringify(report), at, machineId);
    },
  };
}
export type ServerMachinesRepo = ReturnType<typeof createServerMachinesRepo>;
