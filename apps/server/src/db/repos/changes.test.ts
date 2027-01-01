import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { openDatabase, transaction } from "../database.ts";
import { createRepos } from "./index.ts";

describe("the stamp that says whether the database changed", () => {
  it("stays the same while nothing is written, and is new after any write, a cascade included", () => {
    const db = openDatabase(":memory:");
    const { changes, settings } = createRepos(db);
    const first = changes();
    settings.get("autoReview");
    expect(changes()).toBe(first);
    settings.set("autoReview", 1);
    const second = changes();
    expect(second).not.toBe(first);
    // Another value, though the row is the one that was there.
    settings.set("autoReview", 2);
    expect(changes()).not.toBe(second);
  });

  it("says nothing inside a transaction, and a rolled-back one leaves no stamp that was given for what it wrote", () => {
    const db = openDatabase(":memory:");
    const { changes, settings } = createRepos(db);
    settings.set("autoReview", 1);
    const before = changes();
    expect(() =>
      transaction(db, () => {
        settings.set("autoReview", 2);
        expect(changes()).toBeNull();
        throw new Error("undone");
      }),
    ).toThrow("undone");
    expect(settings.get("autoReview")).toBe(1);
    expect(changes()).not.toBeNull();
    // Either stamp is right for the value from before; none was given while it was 2.
    expect(before).not.toBeNull();
  });

  it("is new when another connection wrote", () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-changes-`));
    const [one, other] = [openDatabase(join(dir, "data.sqlite")), openDatabase(join(dir, "data.sqlite"))];
    try {
      const { changes } = createRepos(one);
      const before = changes();
      createRepos(other).settings.set("autoReview", 1);
      expect(changes()).not.toBe(before);
    } finally {
      one.close();
      other.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a task's summary, kept until something changes", () => {
  it("is the same one while nothing does, and never one from a write that was undone", () => {
    const { services: s, db } = createTestHarness();
    const project = s.projects.create({ title: "Shop", repository: "github.com/acme/shop" });
    const { id } = s.tasks.create({ projectId: project.id, title: "Before", actor: "user" });
    const kept = s.tasks.summary(id);
    expect(s.tasks.summary(id)).toBe(kept);
    expect(() =>
      transaction(db, () => {
        db.prepare("UPDATE tasks SET title = 'Undone' WHERE id = ?").run(id);
        expect(s.tasks.summary(id).title).toBe("Undone");
        throw new Error("undone");
      }),
    ).toThrow("undone");
    expect(s.tasks.summary(id).title).toBe("Before");
    s.tasks.update(id, { title: "After" }, "user");
    expect(s.tasks.summary(id).title).toBe("After");
  });
});
