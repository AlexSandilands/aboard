import {
  AutomationVariables,
  normalizeWorkspaceKey,
  type PlanSkillRef,
  type Project,
  overrideValue,
  parseModelChoice,
  type ProjectIcon,
  readChecklist,
  type ReviewSkillRef,
} from "@repo/contracts";
import { parseJson } from "../database.ts";
import type { Sql } from "./sql.ts";

interface ProjectRow {
  id: string;
  title: string;
  workspace_root: string | null;
  workspace_key: string | null;
  repository: string | null;
  machine_id: string | null;
  machine_folder: string | null;
  machine_folder_key: string | null;
  machine_folder_remote: string | null;
  icon_json: string | null;
  t3_project_id: string | null;
  review_skill_json: string | null;
  review_model_json: string | null;
  plan_skill_json: string | null;
  variables_json: string;
  run_on: string | null;
  checklist_json: string | null;
  position: string;
  collapsed: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

const toProject = (r: ProjectRow): Project => ({
  id: r.id,
  title: r.title,
  workspaceRoot: r.workspace_root,
  workspaceKey: r.workspace_key,
  repository: r.repository,
  onMachine:
    r.machine_id && r.machine_folder
      ? { machineId: r.machine_id, folder: r.machine_folder, remote: r.machine_folder_remote }
      : null,
  icon: parseJson<ProjectIcon>(r.icon_json),
  t3ProjectId: r.t3_project_id,
  reviewSkill: parseJson<ReviewSkillRef>(r.review_skill_json),
  reviewModel: overrideValue(parseModelChoice(parseJson(r.review_model_json))),
  planSkill: parseJson<PlanSkillRef>(r.plan_skill_json),
  // A row that no longer parses (a cap lowered later) reads as no overrides rather than breaking the board.
  variables: AutomationVariables.catch([]).parse(parseJson(r.variables_json) ?? []),
  runOn: r.run_on,
  // A check that no longer keeps the rules is left out rather than the whole list (readChecklist).
  checklist: readChecklist(parseJson(r.checklist_json)),
  position: r.position,
  collapsed: r.collapsed !== 0,
  archivedAt: r.archived_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toRow = (p: Project): ProjectRow => ({
  id: p.id,
  title: p.title,
  workspace_root: p.workspaceRoot,
  workspace_key: p.workspaceKey,
  repository: p.repository,
  machine_id: p.onMachine?.machineId ?? null,
  machine_folder: p.onMachine?.folder ?? null,
  machine_folder_key: p.onMachine ? normalizeWorkspaceKey(p.onMachine.folder) : null,
  machine_folder_remote: p.onMachine?.remote ?? null,
  icon_json: p.icon ? JSON.stringify(p.icon) : null,
  t3_project_id: p.t3ProjectId,
  review_skill_json: p.reviewSkill ? JSON.stringify(p.reviewSkill) : null,
  review_model_json: overrideValue(p.reviewModel) ? JSON.stringify(p.reviewModel) : null,
  plan_skill_json: p.planSkill ? JSON.stringify(p.planSkill) : null,
  variables_json: JSON.stringify(p.variables),
  run_on: p.runOn ?? null,
  checklist_json: p.checklist ? JSON.stringify(p.checklist) : null,
  position: p.position,
  collapsed: p.collapsed ? 1 : 0,
  archived_at: p.archivedAt,
  created_at: p.createdAt,
  updated_at: p.updatedAt,
});

/** Typed access to the projects table. */
export function createProjectsRepo(sql: Sql) {
  return {
    list(includeArchived = false): Project[] {
      const where = includeArchived ? "" : "WHERE archived_at IS NULL";
      return sql.all<ProjectRow>(`SELECT * FROM projects ${where} ORDER BY position, id`).map(toProject);
    },
    get(id: string): Project | null {
      const row = sql.get<ProjectRow>("SELECT * FROM projects WHERE id = ?", id);
      return row ? toProject(row) : null;
    },
    byKey(key: string): Project | null {
      const row = sql.get<ProjectRow>("SELECT * FROM projects WHERE workspace_key = ?", key);
      return row ? toProject(row) : null;
    },
    /** Every project of the repository, archived ones too, in lane order: on a board there can be several. */
    byRepository(address: string): Project[] {
      return sql
        .all<ProjectRow>("SELECT * FROM projects WHERE repository = ? ORDER BY position, id", address)
        .map(toProject);
    },
    /** The projects keyed by a folder on the machine, archived ones too (cortex.md#projects-by-machine-and-folder). */
    onMachine(machineId: string): Project[] {
      return sql.all<ProjectRow>("SELECT * FROM projects WHERE machine_id = ?", machineId).map(toProject);
    },
    withWorkspace(): Project[] {
      return sql.all<ProjectRow>("SELECT * FROM projects WHERE workspace_key IS NOT NULL").map(toProject);
    },
    lastPosition(): string | null {
      return sql.get<{ p: string | null }>("SELECT MAX(position) AS p FROM projects")?.p ?? null;
    },
    /** The highest position below `position`, or null when it is the first. */
    positionBefore(position: string): string | null {
      return (
        sql.get<{ p: string | null }>("SELECT MAX(position) AS p FROM projects WHERE position < ?", position)?.p ?? null
      );
    },
    insert(p: Project): void {
      sql.insert("projects", { ...toRow(p) });
    },
    update(p: Project): void {
      sql.update("projects", { ...toRow(p) });
    },
    delete(id: string): void {
      sql.run("DELETE FROM projects WHERE id = ?", id);
    },
  };
}
