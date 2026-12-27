import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, type PrSnapshot } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { openDatabase, transaction } from "../database.ts";
import { createRepos } from "./index.ts";

const pr = (title: string): PrSnapshot => ({
  state: "open",
  title,
  checks: "passing",
  reviewDecision: null,
  mergeable: "mergeable",
  headRef: "feat/x",
  updatedAt: "2026-12-27T09:00:00Z",
});

describe("the stamp that says whether the database changed", () => {
  it("stays the same while nothing is written, and is new after any write, a cascade included", () => {
    const db = openDatabase(":memory:");
    const { changes, settings } = createRepos(db);
    const first = changes();
    settings.get("x");
    expect(changes()).toBe(first);
    settings.set("x", 1);
    const second = changes();
    expect(second).not.toBe(first);
    // Another value, though the row is the one that was there.
    settings.set("x", 2);
    expect(changes()).not.toBe(second);
  });

  it("says nothing inside a transaction, and a rolled-back one leaves no stamp that was given for what it wrote", () => {
    const db = openDatabase(":memory:");
    const { changes, settings } = createRepos(db);
    settings.set("x", 1);
    const before = changes();
    expect(() =>
      transaction(db, () => {
        settings.set("x", 2);
        expect(changes()).toBeNull();
        throw new Error("undone");
      }),
    ).toThrow("undone");
    expect(settings.get("x")).toBe(1);
    expect(changes()).not.toBeNull();
    // Either stamp is right for the value from before; none was given while it was 2.
    expect(before).not.toBeNull();
  });

  it("stays the same through a quiet write, one within another or undone, and is new after the next that isn't", () => {
    const db = openDatabase(":memory:");
    const { changes, settings } = createRepos(db);
    const first = changes();
    changes.quietly(() => settings.set("x", 1));
    changes.quietly(() => {
      settings.set("x", 2);
      changes.quietlyFor("t-1", () => settings.set("x", 3));
      settings.set("x", 4);
    });
    expect(() =>
      transaction(db, () => {
        changes.quietly(() => settings.set("x", 5));
        throw new Error("undone");
      }),
    ).toThrow("undone");
    expect(settings.get("x")).toBe(4);
    expect(changes()).toBe(first);
    settings.set("x", 6);
    expect(changes()).not.toBe(first);
  });

  it("can be asked for what was written since on a connection that may only read, and on one that may write again", () => {
    const db = openDatabase(":memory:");
    const { changes, settings } = createRepos(db);
    db.exec("PRAGMA query_only = ON");
    const before = changes.mark()!;
    expect(changes.mark()).toEqual(before);
    db.exec("PRAGMA query_only = OFF");
    settings.set("x", 1);
    expect(changes.mark()!.rest).not.toBe(before.rest);
  });

  it("is new when another connection wrote", () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-changes-`));
    const [one, other] = [openDatabase(join(dir, "data.sqlite")), openDatabase(join(dir, "data.sqlite"))];
    try {
      const { changes } = createRepos(one);
      const before = changes();
      createRepos(other).settings.set("x", 1);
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

  it("is read again for the one task whose link was checked, with the time of the check", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 27, 10) });
    try {
      const { services: s } = createTestHarness();
      const project = s.projects.create({ title: "Shop", repository: "github.com/acme/shop" });
      const task = (title: string) => s.tasks.create({ projectId: project.id, title, actor: "user" }).id;
      const [linked, other] = [task("Linked"), task("Other")];
      const link = s.links.add(linked, { value: "https://github.com/acme/shop/pull/1" }, "user");
      const checked = () => s.links.setSnapshot(link.id, pr("Same"));
      checked();
      const before = new Map(s.tasks.summaries().map((t) => [t.id, t]));
      vi.setSystemTime(Date.UTC(2026, 11, 27, 10, 5));
      checked();
      const after = new Map(s.tasks.summaries().map((t) => [t.id, t]));
      expect(after.get(linked)!.links[0]!.syncedAt).toBe("2026-12-27T10:05:00.000Z");
      expect(after.get(other)).toBe(before.get(other));
      // What the check found is another matter: that is read again wherever it shows.
      s.links.setSnapshot(link.id, pr("Renamed"));
      expect(s.tasks.summary(linked).links[0]).toMatchObject({ snapshot: { title: "Renamed" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists the tasks as the board has them now, in lane order and without the archived", () => {
    const { services: s } = createTestHarness();
    const project = s.projects.create({ title: "Shop", repository: "github.com/acme/shop" });
    const other = s.projects.create({ title: "Blog", repository: "github.com/acme/blog" });
    const task = (projectId: string, title: string) => s.tasks.create({ projectId, title, actor: "user" }).id;
    const [first, second] = [task(project.id, "First"), task(project.id, "Second")];
    task(other.id, "Elsewhere");
    const titles = (query = {}) => s.tasks.summaries(query).map((t) => t.title);
    expect(titles({ projectId: project.id })).toEqual(["First", "Second"]);
    expect(titles()).toEqual(["First", "Second", "Elsewhere"]);
    // A list is the caller's own: what it does with it is nothing to the next.
    s.tasks.summaries().reverse().pop();
    s.tasks.move(second, { status: "backlog", beforeId: first }, "user");
    expect(titles({ projectId: project.id, status: "backlog" })).toEqual(["Second", "First"]);
    s.tasks.update(second, { archived: true }, "user");
    expect(titles({ projectId: project.id })).toEqual(["First"]);
    expect(titles({ projectId: project.id, includeArchived: true })).toContain("Second");
  });
});
