import { describe, expect, it } from "vitest";
import { createMergeClaims } from "./mergeClaims.ts";

describe("merge claims", () => {
  it("lets one merge of a task go at a time, naming who has it", () => {
    const claims = createMergeClaims();
    const release = claims.claim("t1", "the Merge button", "#4");
    expect(claims.holder("t1")).toBe("the Merge button");
    expect(() => claims.claim("t1", "Sail", "#4")).toThrow(
      "#4's pull request is already being merged by the Merge button",
    );
    // Another task's merge isn't held up.
    claims.claim("t2", "Sail", "#5")();
    release();
    expect(claims.holder("t1")).toBeNull();
  });

  it("ends only its own claim when released twice", () => {
    const claims = createMergeClaims();
    const first = claims.claim("t1", "Sail", "#4");
    first();
    claims.claim("t1", "the Merge button", "#4");
    first();
    expect(claims.holder("t1")).toBe("the Merge button");
  });
});
