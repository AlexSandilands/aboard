import { signOffReason } from "@repo/contracts";
import { describe, expect, it } from "vitest";

import { otherBlocker, signOffView } from "./signOff.logic";

const ASK = "Needs a person: decide the price";
const task = (over: object = {}) =>
  ({
    autoMerge: true,
    status: "review",
    awaitsSignOff: [ASK],
    notMerging: { reason: signOffReason([ASK]), setting: null },
    ...over,
  }) as Parameters<typeof signOffView>[0];

describe("signOffView", () => {
  it("offers the button where the task merges without the user, and says it once", () => {
    expect(signOffView(task())).toEqual({ asks: [ASK], note: [] });
    expect(otherBlocker(task())).toBeNull();
    const checks = { reason: "its checks are failing", setting: null };
    expect(otherBlocker(task({ notMerging: checks }))).toEqual(checks);
    const both = { reason: `Review PRs found 2 points, and ${signOffReason([ASK])}`, setting: null };
    expect(otherBlocker(task({ notMerging: both }))?.reason).toBe("Review PRs found 2 points");
  });

  it("only notes them where the user merges it, and says nothing when nothing waits or the task is done", () => {
    expect(signOffView(task({ autoMerge: null }))).toEqual({ asks: [], note: [ASK] });
    expect(signOffView(task({ awaitsSignOff: undefined }))).toEqual({ asks: [], note: [] });
    expect(signOffView(task({ status: "done" }))).toEqual({ asks: [], note: [] });
  });
});
