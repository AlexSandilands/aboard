import type { SailWork } from "@repo/contracts";
import type { Sql } from "./sql.ts";

interface Row {
  automation: string;
  project_id: string;
  machine_id: string;
}

/** Work and the machine it is (or may be) on. */
export interface WorkOnMachine extends SailWork {
  machineId: string;
}

const toWork = (r: Row): WorkOnMachine => ({
  automation: r.automation,
  projectId: r.project_id,
  machineId: r.machine_id,
});

/** Typed access to sail_machines (picks) and sail_work (who may be acting), see migration 078. */
export function createSailWorkRepo(sql: Sql) {
  return {
    /** The machine picked for an automation in a project; null without. */
    pick(automation: string, projectId: string): string | null {
      return (
        sql.get<{ machine_id: string }>(
          "SELECT machine_id FROM sail_machines WHERE automation = ? AND project_id = ?",
          automation,
          projectId,
        )?.machine_id ?? null
      );
    },
    setPick(automation: string, projectId: string, machineId: string | null): void {
      sql.run("DELETE FROM sail_machines WHERE automation = ? AND project_id = ?", automation, projectId);
      if (machineId) {
        sql.insert("sail_machines", { automation, project_id: projectId, machine_id: machineId });
      }
    },
    /** The machine that may be acting on the work; null when none may. */
    owner(automation: string, projectId: string): string | null {
      return (
        sql.get<{ machine_id: string }>(
          "SELECT machine_id FROM sail_work WHERE automation = ? AND project_id = ?",
          automation,
          projectId,
        )?.machine_id ?? null
      );
    },
    ownedBy(machineId: string): WorkOnMachine[] {
      return sql
        .all<Row>("SELECT * FROM sail_work WHERE machine_id = ? ORDER BY automation, project_id", machineId)
        .map(toWork);
    },
    give(work: WorkOnMachine): void {
      sql.insert("sail_work", {
        automation: work.automation,
        project_id: work.projectId,
        machine_id: work.machineId,
      });
    },
    release(work: WorkOnMachine): void {
      sql.run(
        "DELETE FROM sail_work WHERE automation = ? AND project_id = ? AND machine_id = ?",
        work.automation,
        work.projectId,
        work.machineId,
      );
    },
  };
}
