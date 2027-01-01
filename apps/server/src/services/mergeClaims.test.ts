import { describe, expect, it } from "vitest";
import { createMergeClaims } from "./mergeClaims.ts";

describe("merge claims", () => {
  it("ends only its own claim when released twice", () => {
    const claims = createMergeClaims();
    const first = claims.claim("t1", "Sail", "#4");
    first();
    claims.claim("t1", "the Merge button", "#4");
    first();
    expect(claims.holder("t1")).toBe("the Merge button");
  });
});
