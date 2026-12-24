import { parseSkillFrontmatter, type BoardSkill, type MachineSkillChoice, type SkillFiles } from "@repo/contracts";
import type { Sql } from "./sql.ts";

interface SkillRow {
  name: string;
  body: string;
  files_json: string;
  source: "user" | "automation";
  automation_id: string | null;
  updated_at: string;
}

interface ChoiceRow {
  machine_id: string;
  name: string;
  mode: "off" | "override";
  body: string | null;
  updated_at: string;
}

const toSkill = (r: SkillRow): BoardSkill => ({
  name: r.name,
  description: parseSkillFrontmatter(r.body).description,
  body: r.body,
  files: JSON.parse(r.files_json) as SkillFiles,
  source: r.source,
  automationId: r.automation_id,
  updatedAt: r.updated_at,
});

const toChoice = (r: ChoiceRow): MachineSkillChoice => ({
  name: r.name,
  mode: r.mode,
  body: r.body,
  updatedAt: r.updated_at,
});

/** Typed access to skills: the user's and automations'. */
export function createSkillsRepo(sql: Sql) {
  return {
    /** By name. */
    all(): BoardSkill[] {
      return sql.all<SkillRow>("SELECT * FROM skills ORDER BY name COLLATE NOCASE").map(toSkill);
    },
    get(name: string): BoardSkill | null {
      const row = sql.get<SkillRow>("SELECT * FROM skills WHERE name = ? COLLATE NOCASE", name);
      return row ? toSkill(row) : null;
    },
    /** Adds the skill, or replaces the one of its name. */
    put(skill: Omit<BoardSkill, "description" | "source"> & { source: "user" | "automation"; updatedAt: string }) {
      sql.run(
        `INSERT INTO skills (name, body, files_json, source, automation_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET body = excluded.body, files_json = excluded.files_json,
           source = excluded.source, automation_id = excluded.automation_id, updated_at = excluded.updated_at`,
        skill.name,
        skill.body,
        JSON.stringify(skill.files),
        skill.source,
        skill.automationId,
        skill.updatedAt,
      );
    },
    delete(name: string): boolean {
      return sql.run("DELETE FROM skills WHERE name = ?", name).changes > 0;
    },
    /** An automation is gone: the skills it brought stay, as the user's to keep or delete. */
    forgetAutomation(automationId: string): void {
      sql.run("UPDATE skills SET automation_id = NULL WHERE automation_id = ?", automationId);
    },
  };
}
export type SkillsRepo = ReturnType<typeof createSkillsRepo>;

/** Typed access to machine_skills: what each machine gets of a skill, where that isn't the skill as it is. */
export function createSkillChoicesRepo(sql: Sql) {
  return {
    of(machineId: string): MachineSkillChoice[] {
      return sql
        .all<ChoiceRow>("SELECT * FROM machine_skills WHERE machine_id = ? ORDER BY name", machineId)
        .map(toChoice);
    },
    set(machineId: string, choice: MachineSkillChoice): void {
      sql.run(
        `INSERT INTO machine_skills (machine_id, name, mode, body, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(machine_id, name) DO UPDATE SET mode = excluded.mode, body = excluded.body,
           updated_at = excluded.updated_at`,
        machineId,
        choice.name,
        choice.mode,
        choice.body,
        choice.updatedAt,
      );
    },
    clear(machineId: string, name: string): boolean {
      return sql.run("DELETE FROM machine_skills WHERE machine_id = ? AND name = ?", machineId, name).changes > 0;
    },
    /** The skills some machine has a choice for. */
    names(): string[] {
      return sql.all<{ name: string }>("SELECT DISTINCT name FROM machine_skills").map((r) => r.name);
    },
    /** The skill is gone: no machine's choice for it outlives it. */
    forget(name: string): void {
      sql.run("DELETE FROM machine_skills WHERE name = ?", name);
    },
  };
}
