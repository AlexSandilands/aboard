import { describe, expect, it } from "vitest";
import { filterParams, readFilters } from "~/components/board/boardFilters.logic";
import { filtersOf, filterTerms } from "./filterTerms.logic";

describe("terms", () => {
  it("are the board's filters, and nothing is lost on the way back", () => {
    const params = {
      epic: "e41",
      labels: "ui,bug",
      status: "planned,review",
      tier: "light,none",
      sail: "on,default",
      q: "login label:bug",
      mistakes: "status:reviw",
      not: "is:blocked,has:pr,status:done,label:docs",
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
    } as const;
    const filters = readFilters(params);
    const terms = filterTerms({ filters, projectIds: ["p1"] });
    const back = filtersOf(terms, filters);
    expect(back.projectIds).toEqual(["p1"]);
    expect(filterParams(back.filters)).toEqual(filterParams(filters));
  });
});
