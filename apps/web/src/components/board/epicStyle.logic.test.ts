import { describe, expect, it } from "vitest";
import { epicAccentHue } from "./epicStyle.logic";

describe("epicAccentHue", () => {
  it("never lands near the selection blue", () => {
    for (let i = 0; i < 500; i++) {
      const hue = epicAccentHue(`Epic ${i}`);
      expect(hue).toBeGreaterThanOrEqual(0);
      expect(hue).toBeLessThan(360);
      expect(hue >= 195 && hue < 285).toBe(false);
    }
  });

  it("reaches both sides of the avoided arc", () => {
    const hues = Array.from({ length: 500 }, (_, i) => epicAccentHue(`Epic ${i}`));
    expect(hues.some((h) => h >= 285)).toBe(true);
    expect(hues.some((h) => h < 195)).toBe(true);
  });
});
