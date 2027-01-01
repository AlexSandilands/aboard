import { describe, expect, it } from "vitest";
import { matchesPathPattern } from "./repoPrReview.ts";

describe("sensitive paths", () => {
  it("matches folders at the root by prefix, bare names in any folder, and paths with a slash whole", () => {
    expect(matchesPathPattern(".github/workflows/ci.yml", ".github/")).toBe(true);
    expect(matchesPathPattern("web/.github/x", ".github/")).toBe(false);
    expect(matchesPathPattern("web/yarn.lock", "*.lock")).toBe(true);
    expect(matchesPathPattern("docs/CODEOWNERS", "CODEOWNERS")).toBe(true);
    expect(matchesPathPattern("notes/a.md", "notes/*.md")).toBe(true);
    expect(matchesPathPattern("notes/x/a.md", "notes/*.md")).toBe(false);
    expect(matchesPathPattern("notes/x/a.md", "notes/**/*.md")).toBe(true);
    expect(matchesPathPattern("src/lock.ts", "*.lock")).toBe(false);
  });
});
