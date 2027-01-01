import type { BoardFilterParams } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { filterParams, readFilters } from "./boardFilters.logic";

describe("readFilters / filterParams", () => {
  it("round-trips every filter", () => {
    const params: BoardFilterParams = {
      project: "p1",
      epic: "e1",
      labels: "ui,backend",
      status: "planned,review",
      tier: "light,none",
      sail: "on,default",
      q: "login",
      mistakes: "status:reviw",
      not: "is:blocked,status:done,label:docs",
      updated: "<7d",
      created: ">4w",
      due: "overdue",
      attention: true,
      approval: true,
      pr: true,
      blocked: true,
      priority: true,
      manual: true,
      plan: true,
      inprogress: true,
      archived: true,
    };
    expect(filterParams(readFilters(params), params.project)).toEqual(params);
  });
});
