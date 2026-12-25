import { parseSkillFrontmatter, type BoardSkill, type SkillFiles } from "@repo/contracts";
import type { Sql } from "./sql.ts";

interface SkillRow {
  name: string;
  body: string;
  files_json: string;
  source: "user" | "automation";
  automation_id: string | null;
  updated_at: string;
}

/** One as it is kept: which are off is one of the server's settings (services/skills.ts). */
export type StoredSkill = Omit<BoardSkill, "on">;

const toSkill = (r: SkillRow): StoredSkill => ({
  name: r.name,
  description: parseSkillFrontmatter(r.body).description,
  body: r.body,
  files: JSON.parse(r.files_json) as SkillFiles,
  source: r.source,
  automationId: r.automation_id,
  updatedAt: r.updated_at,
});

/** Typed access to skills: the user's and automations'. */
export function createSkillsRepo(sql: Sql) {
  return {
    /** By name. */
    all(): StoredSkill[] {
      return sql.all<SkillRow>("SELECT * FROM skills ORDER BY name COLLATE NOCASE").map(toSkill);
    },
    get(name: string): StoredSkill | null {
      const row = sql.get<SkillRow>("SELECT * FROM skills WHERE name = ? COLLATE NOCASE", name);
      return row ? toSkill(row) : null;
    },
    /** Adds the skill, or replaces the one of its name. */
    put(skill: Omit<StoredSkill, "description" | "source"> & { source: "user" | "automation"; updatedAt: string }) {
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
