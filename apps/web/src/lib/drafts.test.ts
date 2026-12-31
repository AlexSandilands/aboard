import { describe, expect, it } from "vitest";
import { holdDraft, holdsDrafts } from "./drafts";

describe("unsaved work on the page", () => {
  it("is there until each editor has let go of its own", () => {
    expect(holdsDrafts(null)).toBe(false);
    const plan = holdDraft();
    const theme = holdDraft();
    plan();
    plan();
    expect(holdsDrafts(null)).toBe(true);
    theme();
    expect(holdsDrafts(null)).toBe(false);
  });

  it("counts a field somebody typed in that saves only as it is left", () => {
    expect(holdsDrafts({ value: "30", defaultValue: "10" })).toBe(true);
    expect(holdsDrafts({ value: "10", defaultValue: "10" })).toBe(false);
  });
});
