import { nextHue, OwnSailLimits, type TakesWork } from "@repo/contracts";
import { parseJson } from "../database.ts";
import { routesOf, type MachineRecord } from "./fleet.ts";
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

const recordOf = (r: Row): ServerMachineRecord => ({
  id: r.id,
  instanceId: r.instance_id,
  name: r.name,
  prefix: r.prefix,
  routes: routesOf(r.routes_json),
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

/** What the owner sets for a machine, for every board: Share session history (on until switched off) and Takes new work. */
export interface MachineSettings {
  shareSessions: boolean;
  takesWork: TakesWork;
}

/** Each setting's column, and its value there. 0 is off in both, and 1 what a new machine has. */
const SETTINGS: {
  [K in keyof MachineSettings]: { column: string; values: ReadonlyArray<readonly [MachineSettings[K], number]> };
} = {
  shareSessions: {
    column: "share_sessions",
    values: [
      [true, 1],
      [false, 0],
    ],
  },
  takesWork: {
    column: "takes_work",
    values: [
      ["yes", 1],
      ["no", 0],
      ["picked", 2],
    ],
  },
};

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
    /**
     * Inserts it, with a colour no other has, or writes it over the one with its id; the id it knows the server by, its
     * first prefix and its colour stay.
     */
    put(machine: ServerMachineRecord): void {
      const row = rowOf(machine);
      const cols = Object.keys(row) as Array<keyof Row>;
      const taken = sql.all<{ color: number | null }>("SELECT color FROM machines").flatMap((m) => m.color ?? []);
      sql.run(
        `INSERT INTO machines (${cols.join(", ")}, color) VALUES (${cols.map(() => "?").join(", ")}, ?)
         ON CONFLICT(id) DO UPDATE SET ${cols
           .filter((c) => c !== "id" && c !== "known_as" && c !== "prefix")
           .map((c) => `${c} = excluded.${c}`)
           .join(", ")}`,
        ...cols.map((c) => row[c]),
        nextHue(taken),
      );
    },
    /** The id the machine knows the server by: another install took its place, which joined with another board. */
    setKnownAs(id: string, knownAs: string): void {
      sql.run("UPDATE machines SET known_as = ? WHERE id = ?", knownAs, id);
    },
    delete(id: string): void {
      sql.run("DELETE FROM machines WHERE id = ?", id);
    },

    /** One of its settings; what a new machine has for one that isn't on the list. */
    setting<K extends keyof MachineSettings>(machineId: string, key: K): MachineSettings[K] {
      const { column, values } = SETTINGS[key];
      const row = sql.get<{ v: number }>(`SELECT ${column} AS v FROM machines WHERE id = ?`, machineId);
      const kept = row?.v ?? 1;
      return (values.find(([, v]) => v === kept) ?? values.find(([, v]) => v === 0)!)[0];
    },
    set<K extends keyof MachineSettings>(machineId: string, key: K, value: MachineSettings[K]): void {
      const { column, values } = SETTINGS[key];
      sql.run(`UPDATE machines SET ${column} = ? WHERE id = ?`, values.find(([of]) => of === value)![1], machineId);
    },

    /** Its colour, as a hue; null for a machine that isn't on the list. */
    color(machineId: string): number | null {
      return sql.get<{ color: number | null }>("SELECT color FROM machines WHERE id = ?", machineId)?.color ?? null;
    },
    setColor(machineId: string, hue: number): void {
      sql.run("UPDATE machines SET color = ? WHERE id = ?", hue, machineId);
    },

    /** The limits set for the machine, for all boards together; null while it has none of its own. */
    sailLimits(machineId: string): OwnSailLimits | null {
      const row = sql.get<{ v: string | null }>("SELECT sail_limits_json AS v FROM machines WHERE id = ?", machineId);
      return OwnSailLimits.safeParse(parseJson(row?.v ?? null)).data ?? null;
    },
    setSailLimits(machineId: string, limits: OwnSailLimits | null): void {
      sql.run(
        "UPDATE machines SET sail_limits_json = ? WHERE id = ?",
        limits === null ? null : JSON.stringify(limits),
        machineId,
      );
    },
  };
}
export type ServerMachinesRepo = ReturnType<typeof createServerMachinesRepo>;
