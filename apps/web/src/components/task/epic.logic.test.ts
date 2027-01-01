import type { TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  deliveryDescription,
  epicChildGroups,
  epicMergesInto,
  epicOptions,
  epicPrLink,
  showOnBoardToggle,
} from "./epic.logic";

const task = (id: string, overrides: Partial<TaskSummary> = {}) =>
  ({ id, number: 1, kind: "task", projectId: "p", status: "backlog", archivedAt: null, ...overrides }) as TaskSummary;

describe("epicChildGroups", () => {
  it("groups by status in board order, skipping empty statuses and putting archived children last", () => {
    const groups = epicChildGroups([
      task("r", { status: "review" }),
      task("old", { archivedAt: "2026-10-01" }),
      task("b"),
    ]);
    expect(groups.map((g) => [g.status, g.tasks.map((t) => t.id)])).toEqual([
      ["backlog", ["b", "old"]],
      ["review", ["r"]],
    ]);
  });
});

describe("epicOptions", () => {
  const tasks = [
    task("e2", { kind: "epic", number: 9 }),
    task("e1", { kind: "epic", number: 3 }),
    task("elsewhere", { kind: "epic", projectId: "q" }),
    task("archived", { kind: "epic", archivedAt: "2026-10-01" }),
    task("plain"),
  ];

  it("lists open epics in the task's project by number", () => {
    expect(epicOptions(tasks, { kind: "task", projectId: "p" }).map((t) => t.id)).toEqual(["e1", "e2"]);
  });

  it("offers nothing to an epic", () => {
    expect(epicOptions(tasks, { kind: "epic", projectId: "p" })).toEqual([]);
  });
});

describe("showOnBoardToggle", () => {
  it("sets the filter when the board shows everything", () => {
    expect(showOnBoardToggle("e1", null)).toEqual({ label: "Show on board", pressed: false, next: "e1" });
  });

  it("is pressed and clears the filter when the board shows this epic", () => {
    expect(showOnBoardToggle("e1", "e1")).toEqual({ label: "Showing on board", pressed: true, next: null });
  });
});

describe("where an epic's pull request goes", () => {
  const pr = (number: number, defaultBranch?: string, baseRef?: string) => ({
    kind: "pr",
    ref: { host: "github.com", repo: "acme/shop", number },
    snapshot: { defaultBranch, baseRef },
  });
  const epic = (links: unknown[], number: number | null) =>
    task("e", {
      links: links as TaskSummary["links"],
      integrationMerge: {
        merged: false,
        pr: number === null ? null : { repo: "acme/shop", number },
      } as TaskSummary["integrationMerge"],
    });

  it("finds the epic's own pull request only", () => {
    expect(epicPrLink(epic([pr(3, "trunk"), pr(7, "develop")], 7))?.snapshot?.defaultBranch).toBe("develop");
    expect(epicPrLink(epic([pr(3, "trunk")], null))).toBeNull();
    expect(epicPrLink(epic([pr(3, "trunk")], 7))).toBeNull();
  });

  it("says its branch merges where the pull request goes, also when that isn't the default branch", () => {
    expect(epicMergesInto(epic([pr(7, "develop", "staging")], 7), "develop")).toBe("staging");
    expect(epicMergesInto(epic([pr(7, "develop")], 7), "develop")).toBe("develop");
    expect(epicMergesInto(epic([pr(3, "develop", "staging")], null), "develop")).toBe("develop");
    expect(epicMergesInto(epic([], null), null)).toBe("the default branch");
  });

  it("names the repository's default branch, whatever it is called", () => {
    const own = { integrationBranch: "epic/5-checkout" };
    expect(deliveryDescription(own, "main")).toBe("You merge the epic's pull request into main");
    expect(deliveryDescription(own, "develop")).toBe("You merge the epic's pull request into develop");
    expect(deliveryDescription(own, null)).toBe("You merge the epic's pull request into the default branch");
  });
});
