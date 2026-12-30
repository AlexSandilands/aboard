import { signOffReason } from "@repo/contracts";
import { describe, expect, it } from "vitest";

import { otherBlocker, signOffAsks } from "./signOff.logic";

const ASK = "Needs a person: decide the price";
const pr = (id: string, number: number, repo = "acme/app") => ({
  id,
  kind: "pr",
  url: `https://github.com/${repo}/pull/${number}`,
  ref: { host: "github.com", repo, number },
});
const task = (over: object = {}) =>
  ({
    status: "review",
    links: [pr("l1", 7)],
    awaitsSignOff: [{ linkId: "l1", request: ASK }],
    notMerging: { reason: signOffReason([ASK]), setting: null },
    ...over,
  }) as Parameters<typeof signOffAsks>[0];

describe("what waits for the user's sign-off", () => {
  it("is shown with the button, and said once", () => {
    expect(signOffAsks(task())).toEqual([{ linkId: "l1", pr: null, requests: [ASK] }]);
    expect(otherBlocker(task())).toBeNull();
    const checks = { reason: "its checks are failing", setting: null };
    expect(otherBlocker(task({ notMerging: checks }))).toEqual(checks);
    const both = { reason: `Review PRs found 2 points, and ${signOffReason([ASK])}`, setting: null };
    expect(otherBlocker(task({ notMerging: both }))?.reason).toBe("Review PRs found 2 points");
  });

  it("is by pull request, named once the task has several", () => {
    const links = [pr("l1", 7), pr("l2", 8)];
    const awaitsSignOff = ["l2", "l1"].map((linkId) => ({ linkId, request: ASK }));
    expect(signOffAsks(task({ links, awaitsSignOff }))).toEqual([
      { linkId: "l1", pr: "#7", requests: [ASK] },
      { linkId: "l2", pr: "#8", requests: [ASK] },
    ]);
    const elsewhere = [pr("l1", 7), pr("l2", 7, "acme/docs")];
    expect(signOffAsks(task({ links: elsewhere })).map((a) => a.pr)).toEqual(["acme/app#7"]);
  });

  it("is nothing when nothing waits or the task is done", () => {
    expect(signOffAsks(task({ awaitsSignOff: undefined }))).toEqual([]);
    expect(signOffAsks(task({ status: "done" }))).toEqual([]);
  });
});
