import { describe, expect, it } from "vitest";
import { withConfigValue } from "./sail.logic";

describe("config forms", () => {
  it("sets a key, or clears it so it inherits, without touching the others", () => {
    expect(withConfigValue({ budget: 5, tier: "fast" }, "budget", 7)).toEqual({ budget: 7, tier: "fast" });
    expect(withConfigValue({ budget: 5, tier: "fast" }, "budget", undefined)).toEqual({ tier: "fast" });
  });
});
