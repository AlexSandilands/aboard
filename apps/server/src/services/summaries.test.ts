import { StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { seedLarge } from "../dev/largeSeed.ts";
import { LOCAL_OWNER } from "../http/caller.ts";
import { NOT_IN_SUMMARIES } from "../db/repos/changes.ts";
import { createRepos } from "../db/repos/index.ts";
import { createTestHarness } from "../test/harness.ts";
import { asRequester, requesterOf } from "./requester.ts";
import { assembleSummaries } from "./summaries.ts";

// The board's summaries are kept until something they show is written (services/summaries.ts). These hold them against
// what a fresh read gives, as one kept too long would show the user, Sail and the agents a task as it no longer is.

afterEach(() => void vi.restoreAllMocks());

type Harness = ReturnType<typeof createTestHarness>;

const asOwner = <T>(fn: () => T): T => asRequester(requesterOf(LOCAL_OWNER), fn);

function board(tasks: number): Harness {
  const h = createTestHarness({ role: "cortex" });
  asOwner(() => seedLarge(h.services, h.db, { tasks, logbookEntries: tasks * 5, runs: tasks * 2 }));
  return h;
}

/** Everything the board shows of its tasks, from repositories that have kept nothing. */
function readAfresh({ db }: Harness) {
  const repos = createRepos(db, { inCloud: true });
  return [...assembleSummaries(repos, repos.tasks.list()).values()].map((t) => t.summary);
}

/** The same numbers every run: a failure can be run again. */
function randoms(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
  return { next, pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]! };
}

describe("the summaries the board keeps", () => {
  it.each([1, 2])("are what a fresh read gives after any change, whichever tasks it shows on (%i)", (seed) => {
    const h = board(30);
    const { services: s, db } = h;
    const { next, pick } = randoms(seed);
    const tasks = () => s.tasks.summaries();
    const task = () => pick(tasks()).id;
    const loose = () => pick(tasks().filter((t) => t.kind !== "epic")).id;
    const epic = () => pick(tasks().filter((t) => t.kind === "epic")).id;
    const { projectId } = tasks()[0]!;
    const trashed: string[] = [];
    let n = 0;
    const changes: Record<string, () => unknown> = {
      create: () => s.tasks.create({ projectId, title: `New ${n}`, blockedBy: [loose()] }),
      rename: () => s.tasks.update(task(), { title: `Renamed ${n}` }, "user"),
      relabel: () => s.tasks.update(task(), { labels: [`label-${n}`] }, "user"),
      move: () => s.tasks.move(loose(), { status: pick(["backlog", "review", "done"]) }, "user"),
      reorder: () => s.tasks.move(loose(), { beforeId: loose() }, "user"),
      step: () => {
        const steps = s.tasks.detail(loose()).phases.flatMap((p) => p.steps);
        if (steps.length > 0) s.plans.updateStep(pick(steps).id, { status: pick(["done", "blocked"]) }, "agent");
      },
      plan: () => s.plans.setPlan(loose(), { phases: [{ title: "Only", steps: [{ title: `Step ${n}` }] }] }, "user"),
      note: () => s.tasks.addNote(task(), `Note ${n}`, "agent"),
      block: () => s.tasks.update(loose(), { addBlockedBy: [loose()] }, "user"),
      unblock: () => {
        const blocked = tasks().find((t) => t.blockedBy.length > 0);
        if (blocked) s.tasks.update(blocked.id, { removeBlockedBy: [blocked.blockedBy[0]!.id] }, "user");
      },
      intoEpic: () => s.tasks.update(loose(), { epicId: epic() }, "user"),
      outOfEpic: () => s.tasks.update(loose(), { epicId: null }, "user"),
      close: () => s.tasks.close(loose(), { resolution: "duplicate", byTaskId: loose() }, "user"),
      archive: () => s.tasks.update(loose(), { archived: true }, "user"),
      delete: () => trashed.push(...s.tasks.delete([loose()], {}, "user")),
      restore: () => trashed.length > 0 && s.tasks.restore([trashed.pop()!], "user"),
      attention: () => s.attention.request(loose(), `Look ${n}`, "agent"),
      link: () => s.links.add(loose(), { value: `https://github.com/acme/storefront/pull/${9_000 + n}` }, "agent"),
      checked: () => {
        const link = s.links.listByKind("pr").find((l) => l.kind === "pr" && l.snapshot);
        if (link?.kind === "pr") s.links.setSnapshot(link.id, { ...link.snapshot!, title: pick(["One", "Two"]) });
      },
      project: () => s.projects.update(projectId, { targetBranch: pick(["develop", null]) }),
      settings: () => s.settings.update({ reviewMaxRounds: 2 + (n % 3) }),
      undone: () => {
        db.exec("BEGIN");
        db.prepare("UPDATE tasks SET title = 'Undone' WHERE id = ?").run(loose());
        db.exec("ROLLBACK");
      },
    };
    const done = new Map<string, number>();
    for (n = 0; n < 120; n++) {
      const name = pick(Object.keys(changes));
      try {
        asOwner(() => changes[name]!());
        done.set(name, (done.get(name) ?? 0) + 1);
      } catch {
        // Refused (a cycle, an epic's status, a task closed against itself): as good a change as any to check after.
      }
      // Now and then several changes come before anybody looks.
      if (next() < 0.3) continue;
      expect(tasks(), `after ${name}, change ${n}`).toEqual(readAfresh(h));
    }
    // Every kind of change went through at least once, or it was never tried.
    expect(Object.keys(changes).filter((name) => !done.has(name))).toEqual([]);
  });

  it("are read again after a write that is no task's, also when one that failed came before it", () => {
    const { services: s, db } = createTestHarness();
    const project = s.projects.create({ title: "Shop", repository: "github.com/acme/shop" });
    const { id } = s.tasks.create({ projectId: project.id, title: "Shelves", actor: "user" });
    expect(s.tasks.summary(id).projectTargetBranch).toBeNull();
    // Its trigger ran before SQLite refused it, so it was heard of but isn't among the rows written.
    expect(() => db.prepare("INSERT INTO task_labels (task_id, label) VALUES ('none', 'a')").run()).toThrow(
      "FOREIGN KEY",
    );
    db.prepare("UPDATE projects SET target_branch = 'develop' WHERE id = ?").run(project.id);
    expect(s.tasks.summary(id).projectTargetBranch).toBe("develop");
  });

  it("read again only what a change touched", () => {
    const h = board(60);
    const { services: s } = h;
    const before = new Map(s.tasks.summaries().map((t) => [t.id, t]));
    const task = [...before.values()].find((t) => t.kind !== "epic" && !t.parent && t.blocks.length === 0)!;
    s.plans.updateStep(s.tasks.detail(task.id).phases[0]!.steps[0]!.id, { status: "blocked" }, "agent");
    s.tasks.addNote(task.id, "Stuck", "agent");
    const read = new Set(
      s.tasks
        .summaries()
        .filter((t) => before.get(t.id) !== t)
        .map((t) => t.id),
    );
    expect([...read]).toEqual([task.id]);
  });

  it("are made of no table whose writes are taken for nothing they show", () => {
    const h = board(20);
    const read = new Set<string>();
    for (const method of ["all", "get"] as const) {
      // oxlint-disable-next-line typescript/unbound-method -- called with its statement below
      const real = StatementSync.prototype[method] as (...params: unknown[]) => unknown;
      vi.spyOn(StatementSync.prototype, method).mockImplementation(function (this: StatementSync, ...params) {
        for (const [, table] of this.sourceSQL.matchAll(/\b(?:FROM|JOIN)\s+(\w+)/g)) read.add(table!);
        return real.apply(this, params) as never;
      });
    }
    readAfresh(h);
    expect([...read]).toEqual(expect.arrayContaining(["tasks", "plan_steps", "task_links", "sail_runs"]));
    expect(NOT_IN_SUMMARIES.filter((table) => read.has(table))).toEqual([]);
  });
});
