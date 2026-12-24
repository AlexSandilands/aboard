import type { Db } from "./database.ts";

interface OldTemplate {
  id: string;
  title_pattern: string;
  description: string | null;
  labels_json: string;
  plan_context: string | null;
  phases_json: string;
}

type OldPhase = { title: string; steps: Array<{ title: string; notes?: string | null }> };

/** A template's plan as text: its context, then each phase with its steps as a list, a step's notes under it. */
function planText(template: OldTemplate): string[] {
  const phases = (JSON.parse(template.phases_json) as OldPhase[]).filter((phase) => phase.steps.length > 0);
  return [
    ...(template.plan_context?.trim() ? [template.plan_context.trim()] : []),
    ...phases.map((phase) => {
      const steps = phase.steps.map((step) => {
        const notes = step.notes?.trim();
        return `- ${step.title}${notes ? `\n${notes.replace(/^(?=.)/gm, "  ")}` : ""}`;
      });
      return `**${phase.title}**\n\n${steps.join("\n")}`;
    }),
  ];
}

/**
 * A recurring rule has the title, details and labels of its tasks itself, copied from the template it named. The
 * template's plan goes on the end of the details, as a rule's task has no plan of its own any more. A rule whose template
 * was deleted made nothing: it is kept, switched off, titled with its name.
 */
export function recurringOwnTask(db: Db): void {
  db.exec(`
    ALTER TABLE sail_recurring ADD COLUMN task_title TEXT NOT NULL DEFAULT '';
    ALTER TABLE sail_recurring ADD COLUMN details TEXT NOT NULL DEFAULT '';
    ALTER TABLE sail_recurring ADD COLUMN labels_json TEXT NOT NULL DEFAULT '[]';
  `);
  const templates = new Map(
    (db.prepare("SELECT * FROM task_templates").all() as unknown as OldTemplate[]).map((t) => [t.id, t]),
  );
  const rules = db.prepare("SELECT id, name, template_id FROM sail_recurring").all() as Array<{
    id: string;
    name: string;
    template_id: string | null;
  }>;
  const fill = db.prepare("UPDATE sail_recurring SET task_title = ?, details = ?, labels_json = ? WHERE id = ?");
  const withoutTemplate = db.prepare("UPDATE sail_recurring SET task_title = ?, enabled = 0 WHERE id = ?");
  for (const rule of rules) {
    const template = rule.template_id === null ? undefined : templates.get(rule.template_id);
    if (!template) {
      withoutTemplate.run(rule.name, rule.id);
      continue;
    }
    const details = [...(template.description?.trim() ? [template.description.trimEnd()] : []), ...planText(template)];
    fill.run(template.title_pattern.trim() || rule.name, details.join("\n\n"), template.labels_json, rule.id);
  }
  db.exec("ALTER TABLE sail_recurring DROP COLUMN template_id");
}
