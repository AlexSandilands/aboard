import {
  AutomationApproval,
  AutomationProposal,
  CustomAction,
  CustomFilters,
  CustomTrigger,
  withMachineReplaced,
  type CustomAutomation,
} from "@repo/contracts";
import type { Sql } from "./sql.ts";

interface CustomRow {
  id: string;
  name: string;
  trigger_json: string;
  filters_json: string;
  action_json: string;
  armed_at: string;
  armed_projects_json: string;
  machine_id: string | null;
  proposal_json: string | null;
  approval_json: string | null;
  off_because: string | null;
  off_until_edited: number;
  gone_variables_json: string | null;
  created_at: string;
  updated_at: string;
}

const toCustom = (r: CustomRow): CustomAutomation => ({
  id: r.id,
  name: r.name,
  // Written through the schemas, so they parse; a hand-edited row that doesn't is a corrupt database.
  trigger: CustomTrigger.parse(JSON.parse(r.trigger_json)),
  filters: CustomFilters.parse(JSON.parse(r.filters_json)),
  action: CustomAction.parse(JSON.parse(r.action_json)),
  armedAt: r.armed_at,
  armedProjects: JSON.parse(r.armed_projects_json || "{}") as Record<string, string>,
  machineId: r.machine_id,
  // Only where there is one: an automation the owner wrote has neither.
  ...(r.proposal_json ? { proposal: AutomationProposal.parse(JSON.parse(r.proposal_json)) } : {}),
  ...(r.approval_json ? { approval: AutomationApproval.parse(JSON.parse(r.approval_json)) } : {}),
  ...(r.off_because ? { offBecause: r.off_because } : {}),
  ...(r.off_until_edited ? { offUntilEdited: true } : {}),
  ...(r.gone_variables_json ? { goneVariables: JSON.parse(r.gone_variables_json) as string[] } : {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toRow = (c: CustomAutomation) => ({
  id: c.id,
  name: c.name,
  trigger_json: JSON.stringify(c.trigger),
  filters_json: JSON.stringify(c.filters),
  action_json: JSON.stringify(c.action),
  armed_at: c.armedAt,
  armed_projects_json: JSON.stringify(c.armedProjects),
  machine_id: c.machineId ?? null,
  proposal_json: c.proposal ? JSON.stringify(c.proposal) : null,
  approval_json: c.approval ? JSON.stringify(c.approval) : null,
  off_because: c.offBecause ?? null,
  off_until_edited: c.offUntilEdited ? 1 : 0,
  gone_variables_json: c.goneVariables ? JSON.stringify(c.goneVariables) : null,
  created_at: c.createdAt,
  updated_at: c.updatedAt,
});

/** Typed access to sail_custom: the automations the user defined. */
export function createSailCustomRepo(sql: Sql) {
  return {
    get(id: string): CustomAutomation | null {
      const row = sql.get<CustomRow>("SELECT * FROM sail_custom WHERE id = ?", id);
      return row ? toCustom(row) : null;
    },
    /** Oldest first, the order the catalogue lists them in. */
    all(): CustomAutomation[] {
      return sql.all<CustomRow>("SELECT * FROM sail_custom ORDER BY created_at, rowid").map(toCustom);
    },
    /** The automation called `name` (any case). */
    byName(name: string): CustomAutomation | null {
      const row = sql.get<CustomRow>("SELECT * FROM sail_custom WHERE name = ? COLLATE NOCASE", name);
      return row ? toCustom(row) : null;
    },
    insert(custom: CustomAutomation): void {
      sql.insert("sail_custom", toRow(custom));
    },
    update(custom: CustomAutomation): void {
      sql.update("sail_custom", toRow(custom));
    },
    delete(id: string): void {
      sql.run("DELETE FROM sail_custom WHERE id = ?", id);
    },
    /** What names the machine `from`, alone or in a list, names `to` from now on: a pin, and one an agent asked for. */
    giveMachine(from: string, to: string): void {
      const given = <T>(runOn: T) => (typeof runOn === "string" ? withMachineReplaced(runOn, from, to) : runOn);
      const rows = sql.all<Pick<CustomRow, "id" | "machine_id" | "proposal_json">>(
        "SELECT id, machine_id, proposal_json FROM sail_custom WHERE machine_id IS NOT NULL OR proposal_json IS NOT NULL",
      );
      // Only what names a machine, so a row of an older version is left as it is otherwise.
      for (const { id, machine_id, proposal_json } of rows) {
        const proposal = proposal_json ? (JSON.parse(proposal_json) as { machineId?: unknown }) : null;
        const asked = given(proposal?.machineId);
        const machineId = given(machine_id);
        if (machineId === machine_id && asked === proposal?.machineId) continue;
        const json =
          proposal && asked !== undefined ? JSON.stringify({ ...proposal, machineId: asked }) : proposal_json;
        sql.run("UPDATE sail_custom SET machine_id = ?, proposal_json = ? WHERE id = ?", machineId, json, id);
      }
    },
  };
}
export type SailCustomRepo = ReturnType<typeof createSailCustomRepo>;
