import { describe, expect, it } from "vitest";
import { TEST_JIRA } from "../test/fixtures.ts";
import { createTestHarness } from "../test/harness.ts";

function setup() {
  const h = createTestHarness();
  const project = h.services.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  h.services.settings.update({ ticketSystems: [TEST_JIRA] });
  return { ...h, s: h.services, project };
}

describe("imports service", () => {
  const issue = "https://github.com/acme/app/issues/45";

  it("keeps a title and description the user wrote while the import ran", () => {
    const { s, project } = setup();
    const renamed = s.tasks.create({ projectId: project.id, sourceUrl: issue });
    s.tasks.update(renamed.id, { title: "My own title", description: "My notes" }, "user");
    s.imports.complete(renamed.id, { title: "Imported", description: "Imported body", labels: [] });
    expect(s.tasks.detail(renamed.id)).toMatchObject({ title: "My own title", description: "My notes" });
  });

  it("claims a pending import once per run, counting attempts", () => {
    const { s, project } = setup();
    const task = s.tasks.create({ projectId: project.id, sourceUrl: issue });
    expect(s.imports.claim(task.id)?.attempts).toBe(1);
    expect(s.imports.claim(task.id)?.attempts).toBe(2);
    s.imports.complete(task.id, { title: "T", description: null, labels: [] });
    expect(s.imports.claim(task.id)).toBeNull();
  });
});

describe("importing a milestone", () => {
  const milestone = "https://github.com/acme/app/milestone/7";
  const gh = (n: number) => `https://github.com/acme/app/issues/${n}`;
  const result = (children: string[], total = children.length) => ({
    title: "Checkout v2",
    description: "Ship the new checkout.",
    labels: [],
    epic: { children, total },
  });
  const notes = (task: { events: Array<{ type: string; payload: Record<string, unknown> }> }) =>
    task.events.filter((e) => e.type === "note").map((e) => String(e.payload.text));

  it("moves a loose task already linked to one of its issues in, and leaves one in another epic", () => {
    const { s, project } = setup();
    const loose = s.tasks.create({ projectId: project.id, sourceUrl: gh(1) });
    const other = s.tasks.createEpic({ projectId: project.id, title: "Other" }, [], "user");
    const placed = s.tasks.create({ projectId: project.id, sourceUrl: gh(2), epicId: other.id });
    const task = s.tasks.create({ projectId: project.id, sourceUrl: milestone });
    const { childImports } = s.imports.complete(task.id, result([gh(1), gh(2), gh(3)]));
    expect(childImports).toHaveLength(1);
    expect(s.tasks.summary(loose.id).parent?.id).toBe(task.id);
    expect(s.tasks.summary(placed.id).parent?.id).toBe(other.id);
    expect(notes(s.tasks.detail(task.id))).toEqual([
      `Already on the board, so moved into this epic: #${loose.number}.\n\nLeft where they are, not added: acme/app#2 (#${placed.number} is in epic #${other.number}).`,
    ]);
  });
});
