import { signOffReason } from "@repo/contracts";
import { describe, expect, it } from "vitest";

import { otherBlocker, signOffAsks } from "./signOff.logic";

const ASK = "Needs a person: decide the price";
const task = (over: object = {}) =>
  ({
    status: "review",
    awaitsSignOff: [ASK],
    notMerging: { reason: signOffReason([ASK]), setting: null },
    ...over,
  }) as Parameters<typeof signOffAsks>[0];

describe("what waits for the user's sign-off", () => {
  it("is shown with the button, and said once", () => {
    expect(signOffAsks(task())).toEqual([ASK]);
    expect(otherBlocker(task())).toBeNull();
    const checks = { reason: "its checks are failing", setting: null };
    expect(otherBlocker(task({ notMerging: checks }))).toEqual(checks);
    const both = { reason: `Review PRs found 2 points, and ${signOffReason([ASK])}`, setting: null };
    expect(otherBlocker(task({ notMerging: both }))?.reason).toBe("Review PRs found 2 points");
  });

  it("is nothing when nothing waits or the task is done", () => {
    expect(signOffAsks(task({ awaitsSignOff: undefined }))).toEqual([]);
    expect(signOffAsks(task({ status: "done" }))).toEqual([]);
  });
});
