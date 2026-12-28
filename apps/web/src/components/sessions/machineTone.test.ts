import { describe, expect, it } from "vitest";
import { SUGGESTED_HUES } from "~/components/labels/labels.logic";
import { mixThemeRgbColors, parseThemeRgbColor, themeContrastRatio, themeOklchToRgb } from "~/theme/color";
import { BOARD_THEMES, getThemeColorsForAppearance, type ThemeAppearance } from "~/theme/palettes";
import { MACHINE_TONE, machineColorOf, machineTone } from "./machineTone";

/** The colour a class takes for `hue`, with its opacity: `text-[oklch(0.46_0.16_var(--machine-hue)/0.7)]`. */
function colorIn(classes: string, appearance: ThemeAppearance, hue: number) {
  const parts = classes.split(" ");
  const own = parts.find((c) => c.startsWith("dark:") === (appearance === "dark")) ?? parts[0]!;
  const [, L, C, alpha] = /oklch\(([\d.]+)_([\d.]+)_var\(--machine-hue\)(?:\/([\d.]+))?\)/.exec(own)!;
  return { rgb: themeOklchToRgb({ L: Number(L), C: Number(C), h: hue }), alpha: alpha ? Number(alpha) : 1 };
}

const CANVASES = BOARD_THEMES.flatMap((theme) =>
  (["light", "dark"] as const).flatMap((appearance) => {
    const colors = getThemeColorsForAppearance(theme, appearance);
    if (!colors) return [];
    const black = { r: 0, g: 0, b: 0 };
    return [{ name: `${theme.id} ${appearance}`, appearance, surface: parseThemeRgbColor(colors.surface, black) }];
  }),
);

describe("a machine's colour", () => {
  it.each(CANVASES)("can be read in each of its looks for every swatch, on $name", ({ appearance, surface }) => {
    const over = (classes: string, hue: number, behind = surface) => {
      const { rgb, alpha } = colorIn(classes, appearance, hue);
      return mixThemeRgbColors(behind, rgb, alpha);
    };
    const low = SUGGESTED_HUES.flatMap((hue) => {
      const fill = over(MACHINE_TONE.fill, hue);
      const ratios = {
        filled: themeContrastRatio(over(MACHINE_TONE.ink, hue, fill), fill),
        outlined: themeContrastRatio(over(MACHINE_TONE.ink, hue), surface),
        ran: themeContrastRatio(over(MACHINE_TONE.ran, hue), surface),
      };
      // The faded letter is history, with the number beside it and the words in its title: as large text, 3:1.
      return ratios.filled < 4.5 || ratios.outlined < 4.5 || ratios.ran < 3 ? [{ hue, ...ratios }] : [];
    });
    expect(low).toEqual([]);
  });

  it("is neutral while it can't be told, so nothing reads as a removed machine", () => {
    expect(machineTone(undefined).style).toBeUndefined();
    expect(Object.values(machineTone(undefined)).join(" ")).not.toMatch(/violet|machine-hue/);
  });

  it("is violet, with no hue set, for a machine without one", () => {
    expect(machineTone(null).style).toBeUndefined();
    expect(machineTone(null).ink).toContain("violet");
    // 0 is a hue.
    expect(machineTone(0)).toEqual({ ...MACHINE_TONE, style: { "--machine-hue": 0 } });
  });

  it("is found by either id, or by a name only one machine has", () => {
    const machines = [
      { id: "a", instanceId: "install-a", name: "engine", color: 210 },
      { id: "b", instanceId: "install-b", name: "bridge", color: 300 },
      { id: "c", instanceId: "install-c", name: "bridge", color: 25 },
    ];
    // A session's link has the install's id, a Sail run the board's; neither stands in for the other.
    expect(machineColorOf(machines, { instanceId: "install-c", name: "its old name" })).toBe(25);
    expect(machineColorOf(machines, { instanceId: "c", name: "bridge" })).toBeNull();
    expect(machineColorOf(machines, { machineId: "install-c", name: "bridge" })).toBeNull();
    expect(machineColorOf(machines, { machineId: "c", name: "its old name" })).toBe(25);
    expect(machineColorOf(machines, { name: "engine" })).toBe(210);
    expect(machineColorOf(machines, { name: "bridge" })).toBeNull();
    // Removed: another machine that has its name since isn't it.
    expect(machineColorOf(machines, { machineId: "gone", name: "engine" })).toBeNull();
    expect(machineColorOf(machines, { name: "gone" })).toBeNull();
  });
});
