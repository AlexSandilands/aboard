import { AUTOMATION_SETS, type SailMode } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { alsoOn, anyOn, firstSet } from "./sailSet.logic";

const ASSIST = AUTOMATION_SETS.assist.items.map((i) => i.automation);
const ALL = AUTOMATION_SETS.hands_off.items.map((i) => i.automation);
const list = (modes: Record<string, SailMode>) =>
  [...ALL, "custom:a"].map((key) => ({
    automation: { key, title: key, description: "", alwaysOn: false, blocked: null },
    entry: { mode: modes[key] ?? ("inherit" as const) },
  }));
const on = (keys: readonly string[]) => list(Object.fromEntries(keys.map((key) => [key, "on"])));

describe("the setup guide's Sail step", () => {
  it("starts on Hands-off, unless Assist is just what is on", () => {
    expect(firstSet(list({}))).toBe("hands_off");
    expect(firstSet(on(ASSIST.slice(1)))).toBe("hands_off");
    expect(firstSet(on(ASSIST))).toBe("assist");
    expect(firstSet(on(ALL))).toBe("hands_off");
  });

  it("names what Assist leaves on, one in Preview included, and never a custom one", () => {
    expect(alsoOn("assist", list({ start_planned: "preview", "custom:a": "on", review_prs: "on" }))).toMatchObject([
      { automation: { key: "start_planned" } },
    ]);
    expect(alsoOn("hands_off", on([...ALL, "custom:a"]))).toEqual([]);
  });

  it("knows whether Sail does anything yet", () => {
    expect(anyOn(list({ review_prs: "off" }))).toBe(false);
    expect(anyOn(on(["custom:a"]))).toBe(false);
    expect(anyOn(list({ review_prs: "preview" }))).toBe(true);
  });
});
