import type { TaskSummary } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  approvalHint,
  automationTone,
  boosterLit,
  cardAutomation,
  cardAutomationText,
  showsCardAutomation,
} from "./cardAutomation.logic";

const task = (over: Partial<TaskSummary> = {}) =>
  ({
    kind: "task",
    status: "planned",
    sail: null,
    autoMerge: null,
    mockupFirst: false,
    manual: false,
    archivedAt: null,
    targetBranch: null,
    integrationBranch: null,
    ...over,
  }) as TaskSummary;

const waits = { needed: true, version: "v1", approval: null, origin: null } as TaskSummary["gate"];
const inEpic = { integrationBranch: "epic/5-checkout" };

describe("cardAutomation", () => {
  it("is on by each setting apart", () => {
    expect(cardAutomation(task())).toEqual({ starts: false, merges: false });
    expect(cardAutomation(task({ sail: false, autoMerge: false }))).toEqual({ starts: false, merges: false });
    expect(cardAutomation(task({ sail: true }))).toEqual({ starts: true, merges: false });
    expect(cardAutomation(task({ autoMerge: true }))).toEqual({ starts: false, merges: true });
    expect(cardAutomation(task({ sail: true, autoMerge: true }))).toEqual({ starts: true, merges: true });
  });

  it("merges in an epic with its own branch, whatever the choice, unless the task goes elsewhere", () => {
    expect(cardAutomation(task(inEpic)).merges).toBe(true);
    expect(cardAutomation(task({ ...inEpic, mockupFirst: true })).merges).toBe(true);
    expect(cardAutomation(task({ mockupFirst: true })).merges).toBe(false);
    expect(cardAutomation(task({ ...inEpic, targetBranch: "develop" })).merges).toBe(false);
  });
});

describe("the icon's look", () => {
  const look = (starts: boolean, merges: boolean) => {
    const classes = automationTone({ starts, merges }).split(" ");
    return {
      lit: boosterLit({ starts, merges }),
      accent: classes.includes("text-primary"),
      orangeFire: classes.includes("[--sail-fire:var(--color-orange-500)]"),
      faint: classes.includes("[&>svg]:opacity-60"),
      hidden: classes.includes("opacity-0"),
    };
  };
  const plain = { lit: false, accent: false, orangeFire: false, faint: false, hidden: false };

  it("builds up from faint grey to the accent to the lit booster", () => {
    expect(look(false, false)).toEqual({ ...plain, faint: true, hidden: true });
    expect(look(true, false)).toEqual({ ...plain, accent: true });
    expect(look(true, true)).toEqual({ ...plain, accent: true, lit: true, orangeFire: true });
  });

  it("keeps the booster out, and the icon in sight, when a task merges by itself but Sail doesn't start it", () => {
    expect(look(false, true)).toEqual({ ...plain, faint: true });
  });
});

describe("cardAutomationText", () => {
  it("says both, by where the task is", () => {
    expect(cardAutomationText(task())).toBe("Sail doesn't start it · You merge it");
    expect(cardAutomationText(task({ sail: true, autoMerge: true }))).toBe("Sail starts it · Merges by itself");
    expect(cardAutomationText(task({ sail: true, status: "backlog", mockupFirst: true }))).toBe(
      "Sail starts it once planned · Mockup first",
    );
    expect(cardAutomationText(task({ sail: true, status: "review" }))).toBe("Sail on · You merge it");
    expect(cardAutomationText(task({ status: "in_progress", ...inEpic }))).toBe(
      "Sail off · Merges into the epic's branch by itself",
    );
    expect(cardAutomationText(task({ ...inEpic, mockupFirst: true }))).toBe(
      "Sail doesn't start it · Mockup first, then merges into the epic's branch by itself",
    );
  });

  it("doesn't promise a start that still needs the user's approval", () => {
    expect(cardAutomationText(task({ sail: true, gate: waits }))).toBe("Sail waits for your approval · You merge it");
    expect(cardAutomationText(task({ gate: waits }))).toBe("Sail doesn't start it · You merge it");
  });

  it("doesn't promise a merge that still needs the user's approval, with Sail off", () => {
    const inReview = { status: "review", gate: waits } as const;
    expect(cardAutomationText(task({ ...inReview, autoMerge: true }))).toBe(
      "Sail off · Merges by itself once you approve it",
    );
    expect(cardAutomationText(task({ ...inReview, ...inEpic }))).toBe(
      "Sail off · Merges into the epic's branch by itself once you approve it",
    );
    expect(cardAutomationText(task({ ...inReview, sail: true, autoMerge: true }))).toBe(
      "Sail waits for your approval · Merges by itself",
    );
  });
});

describe("approvalHint", () => {
  it("says how to approve a task whose start or merge waits for it", () => {
    const inReview = { status: "review", gate: waits } as const;
    expect(approvalHint(task({ ...inReview, autoMerge: true }))).toContain(
      "doesn't merge until you approve it. Turn this on",
    );
    expect(approvalHint(task({ ...inReview, ...inEpic }))).toContain("Turn this on");
    expect(approvalHint(task({ ...inReview, sail: true, autoMerge: true }))).toContain("Turn this off and on again");
  });

  it("says nothing when nothing waits", () => {
    expect(approvalHint(task({ status: "review", gate: waits }))).toBeNull();
    expect(approvalHint(task({ status: "review", autoMerge: true }))).toBeNull();
    expect(approvalHint(task({ sail: true }))).toBeNull();
  });
});

describe("showsCardAutomation", () => {
  it("leaves out tasks that are over, for a person or epics", () => {
    for (const status of ["backlog", "planned", "in_progress", "review"] as const) {
      expect(showsCardAutomation(task({ status }))).toBe(true);
    }
    expect(showsCardAutomation(task({ status: "done" }))).toBe(false);
    expect(showsCardAutomation(task({ archivedAt: "2026-12-01T00:00:00Z" }))).toBe(false);
    expect(showsCardAutomation(task({ manual: true }))).toBe(false);
    expect(showsCardAutomation(task({ kind: "epic" }))).toBe(false);
  });
});
