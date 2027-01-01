import { type RecurringRuleView } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { formFromRule, formToInput } from "./recurring.logic";

const rule = (over: Partial<RecurringRuleView> = {}): RecurringRuleView => ({
  id: "r1",
  projectId: "p1",
  name: "Weekly bump",
  taskTitle: "Bump {{date}}",
  details: "Run the checks.",
  labels: ["deps", "chore"],
  schedule: { kind: "weekly", days: [1, 4], time: "09:00" },
  flagSail: true,
  enabled: true,
  lastDueAt: "2026-10-12T09:00:00",
  lastTaskId: null,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  nextDueAt: "2026-10-15T08:00:00.000Z",
  lastTask: null,
  ...over,
});

describe("rule form", () => {
  it("round-trips a rule through the form", () => {
    const input = formToInput(formFromRule(rule()));
    expect(input).toEqual({
      ok: true,
      input: {
        name: "Weekly bump",
        taskTitle: "Bump {{date}}",
        details: "Run the checks.",
        labels: ["deps", "chore"],
        schedule: { kind: "weekly", days: [1, 4], time: "09:00" },
        flagSail: true,
        enabled: true,
      },
    });
    const every = rule({ schedule: { kind: "every", everyDays: 14, startDate: "2026-10-01", time: "06:30" } });
    expect(formToInput(formFromRule(every))).toMatchObject({
      ok: true,
      input: { schedule: { kind: "every", everyDays: 14, startDate: "2026-10-01", time: "06:30" } },
    });
  });
});
