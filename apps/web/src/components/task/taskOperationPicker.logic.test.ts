import { INHERIT, type T3ModelCatalog } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  choiceForModel,
  choiceForRuns,
  inheritText,
  pickerValue,
  runsGroups,
  runsSuffix,
  t3Choice,
} from "./taskOperationPicker.logic";

const opus = { provider: "claude-code" as const, model: "opus", effort: "high" as const };
const neon = { instanceId: "antigravity", model: "neon", options: [] };

describe("a task's operation pick", () => {
  it("shows a model pick in the main list, and inherit for none or a T3 Code pick", () => {
    expect(pickerValue({ model: { tier: "deep" } })).toEqual({ tier: "deep" });
    expect(pickerValue(null)).toBe(INHERIT);
    expect(pickerValue({ t3: { selection: neon, label: "Neon" } })).toBe(INHERIT);
  });

  it("runs a provider's model headless unless it already ran in a terminal; a tier keeps the runner", () => {
    expect(choiceForModel(opus, null)).toEqual({ model: opus, runs: "headless" });
    expect(choiceForModel(opus, { model: { provider: "codex", model: "gpt" }, runs: "terminal" })).toEqual({
      model: opus,
      runs: "terminal",
    });
    // Leaving T3 Code for a CLI model starts headless.
    expect(choiceForModel(opus, { t3: { selection: neon, label: "Neon" } })).toEqual({ model: opus, runs: "headless" });
    expect(choiceForModel({ tier: "deep" }, { model: opus, runs: "terminal" })).toEqual({ model: { tier: "deep" } });
    expect(choiceForModel(INHERIT, { model: opus, runs: "terminal" })).toBeNull();
    expect(choiceForModel(null, null)).toBeNull();
  });

  it("offers Runs only for a provider's model, and changes only that", () => {
    expect(runsGroups({ model: opus })).toMatchObject([
      { id: "runs", label: "Runs", value: "headless", options: [{ id: "headless" }, { id: "terminal" }] },
    ]);
    expect(runsGroups({ model: { tier: "deep" } })).toEqual([]);
    expect(runsGroups(null)).toEqual([]);
    expect(choiceForRuns({ model: opus, runs: "headless" }, "terminal")).toEqual({ model: opus, runs: "terminal" });
    expect(choiceForRuns({ model: { tier: "deep" } }, "terminal")).toEqual({ model: { tier: "deep" } });
    expect(choiceForRuns({ model: opus }, "nowhere")).toEqual({ model: opus });
  });

  it("names where a provider's model runs in the trigger", () => {
    expect(runsSuffix({ model: opus, runs: "terminal" })).toBe("Terminal");
    expect(runsSuffix({ model: opus })).toBe("Headless");
    expect(runsSuffix({ model: { tier: "deep" } })).toBeNull();
  });

  it("captures a T3 Code model's label with its options", () => {
    const catalog = {
      favorites: [],
      providers: [
        {
          instanceId: "antigravity",
          driver: "antigravity",
          displayName: "Antigravity",
          ready: true,
          message: null,
          models: [
            {
              slug: "neon",
              name: "Neon",
              isLegacy: false,
              badge: null,
              options: [
                {
                  id: "reasoning",
                  label: "Reasoning",
                  type: "select",
                  options: [{ id: "high", label: "High", isDefault: false }],
                },
              ],
            },
          ],
        },
      ],
    } as unknown as T3ModelCatalog;
    const picked = { ...neon, options: [{ id: "reasoning", value: "high" }] };
    expect(t3Choice(catalog, picked)).toEqual({ t3: { selection: picked, label: "Neon, High" } });
  });

  it("says where inherit runs when one automation applies", () => {
    expect(inheritText("Opus 5.5", "t3")).toBe("Opus 5.5 · T3 Code");
    expect(inheritText("Opus 5.5", null)).toBe("Opus 5.5");
  });
});
