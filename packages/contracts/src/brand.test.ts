import { describe, expect, it } from "vitest";
import { BRAND_REPOSITORY } from "./brand.ts";

describe("parseGitHubRepository", () => {
  it("finds this repo's own", () => {
    expect(BRAND_REPOSITORY).not.toBeNull();
  });
});
