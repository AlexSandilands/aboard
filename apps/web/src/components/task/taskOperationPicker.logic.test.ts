import { EMPTY_MODEL_TIERS, INHERIT, type T3ModelCatalog } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  choiceForModel,
  inheritRunner,
  inheritText,
  pickerValue,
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

  it("runs a provider's model headless; a tier keeps the runner", () => {
    expect(choiceForModel(opus)).toEqual({ model: opus, runs: "headless" });
    expect(choiceForModel({ tier: "deep" })).toEqual({ model: { tier: "deep" } });
    expect(choiceForModel(INHERIT)).toBeNull();
    expect(choiceForModel(null)).toBeNull();
  });

  it("names where a provider's model runs in the trigger", () => {
    expect(runsSuffix({ model: opus, runs: "headless" })).toBe("Headless");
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

  it("runs inherit headless when it comes down to a provider's model, else where the automation says", () => {
    const settings = {
      providers: [{ id: "claude-code" as const, enabled: true }],
      modelTiers: EMPTY_MODEL_TIERS,
      modelProfiles: [],
      operationModels: { taskRun: opus },
    };
    expect(inheritRunner("taskRun", {}, settings, "t3")).toBe("headless");
    expect(inheritRunner("taskRun", { automation: [{ tier: "deep" }] }, settings, "t3")).toBe("t3");
    expect(inheritRunner("prFix", {}, settings, "auto")).toBe("auto");
    expect(inheritRunner("taskRun", {}, settings, null)).toBeNull();
  });

  it("says where inherit runs when one automation applies", () => {
    expect(inheritText("Opus 5.5", "t3")).toBe("Opus 5.5 · T3 Code");
    expect(inheritText("Opus 5.5", null)).toBe("Opus 5.5");
  });
});
