import { describe, expect, it } from "vitest";
import { shouldClearCache } from "./shell.logic.ts";

describe("shouldClearCache", () => {
  it("clears on a fresh profile", () => {
    expect(shouldClearCache({ cacheVersion: null }, "1.2.0")).toBe(true);
  });

  it("clears after an update or a downgrade", () => {
    expect(shouldClearCache({ cacheVersion: "1.1.0" }, "1.2.0")).toBe(true);
    expect(shouldClearCache({ cacheVersion: "1.3.0" }, "1.2.0")).toBe(true);
  });

  it("keeps the cache when the version is the same", () => {
    expect(shouldClearCache({ cacheVersion: "1.2.0" }, "1.2.0")).toBe(false);
  });
});
