import { STANDALONE_PAGE_COLORS } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import defaultThemePaint from "./defaultThemePaint.json";

// U13: the sign-in and first-run pages drew in colours of their own. They take the default theme's.
describe("the standalone pages' colours", () => {
  it("are the default theme's, in light and dark", () => {
    for (const [name, [light, dark]] of Object.entries(STANDALONE_PAGE_COLORS)) {
      const key = `--app-theme-${name}` as keyof typeof defaultThemePaint.light.vars;
      expect([name, light, dark]).toEqual([name, defaultThemePaint.light.vars[key], defaultThemePaint.dark.vars[key]]);
    }
  });
});
