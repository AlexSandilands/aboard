import { EMPTY_MODEL_TIERS, type ModelChoice, type ModelTierSetting } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  isT3DefaultKey,
  modelItemOfTarget,
  modelSummary,
  selectedModelItem,
  t3PlaceholderLabel,
  usedByTier,
  withT3DefaultRows,
} from "./agents.logic";
import { newHandoff } from "../customHandoffs.logic";

describe("modelItemOfTarget", () => {
  it("names a tier or a custom model from its settings target", () => {
    expect(modelItemOfTarget("agents.models.tiers.deep")).toEqual({ kind: "tier", tier: "deep" });
    expect(modelItemOfTarget("agents.models.custom.codex-6-1")).toEqual({ kind: "custom", id: "codex-6-1" });
  });

  it("names nothing for the lists, other pages or an unknown tier", () => {
    expect(modelItemOfTarget("agents.models.tiers.list")).toBeNull();
    expect(modelItemOfTarget("agents.models.tiers")).toBeNull();
    expect(modelItemOfTarget("agents.models")).toBeNull();
    expect(modelItemOfTarget("agents.providers.codex.mcp")).toBeNull();
    expect(modelItemOfTarget(null)).toBeNull();
  });
});

describe("usedByTier", () => {
  const handoff = (id: string, model: ModelChoice) => ({ ...newHandoff(id), name: `Do ${id}`, model });
  const names = (uses: ReturnType<typeof usedByTier>) => uses.map((use) => use.name);

  it("lists what runs on a tier by default, linked to where each is picked", () => {
    const none = { operationModels: {}, customHandoffs: [] };
    expect(usedByTier("light", none)).toEqual([
      { key: "customDetached", name: "Your scheduled automations", to: "sail.automations" },
      { key: "issueImport", name: "Issue import", to: "agents.operations.issueImport" },
      { key: "ask", name: "Ask", to: null },
      { key: "projectChecklist", name: "Project checklists", to: null },
    ]);
    expect(names(usedByTier("standard", none))).toEqual(["Backup reviewer", "PR reviews", "Orchestrate"]);
    expect(names(usedByTier("deep", none))).toEqual(["Improve automations"]);
  });

  it("goes by what is picked, hand-offs included", () => {
    const settings = {
      operationModels: {
        improve: { tier: "light" },
        taskRun: { tier: "deep" },
        orchestrate: { profile: "fast" },
      } as const,
      customHandoffs: [handoff("deep-one", { tier: "deep" }), handoff("own", "inherit")],
    };
    expect(names(usedByTier("light", settings))).toContain("Improve automations");
    expect(names(usedByTier("standard", settings))).not.toContain("Orchestrate");
    expect(usedByTier("deep", settings)).toEqual([
      { key: "taskRun", name: "Task runs", to: "agents.operations.taskRun" },
      { key: "deep-one", name: "“Do deep-one” hand-off", to: "agents.handoffs.deep-one" },
    ]);
  });

  it("is empty for a tier nothing runs on", () => {
    expect(usedByTier("deep", { operationModels: { improve: { tier: "light" } }, customHandoffs: [] })).toEqual([]);
  });
});

describe("selectedModelItem", () => {
  const profiles = [{ id: "fast" }];

  it("keeps a picked tier or an existing custom model", () => {
    expect(selectedModelItem({ kind: "tier", tier: "deep" }, profiles)).toEqual({ kind: "tier", tier: "deep" });
    expect(selectedModelItem({ kind: "custom", id: "fast" }, profiles)).toEqual({ kind: "custom", id: "fast" });
  });

  it("falls back to the first tier with nothing picked or a deleted custom model", () => {
    expect(selectedModelItem(null, profiles)).toEqual({ kind: "tier", tier: "light" });
    expect(selectedModelItem({ kind: "custom", id: "gone" }, profiles)).toEqual({ kind: "tier", tier: "light" });
  });
});

describe("modelSummary", () => {
  const t3 = {
    selection: { instanceId: "codex", model: "gpt-5.4", options: [] },
    label: "GPT-5.4",
  } as unknown as NonNullable<ModelTierSetting["t3"]>;

  it("prefers the user's description", () => {
    const setting = { ...EMPTY_MODEL_TIERS.light, description: " Sonnet, medium ", cli: { codex: "gpt-5" } };
    expect(modelSummary(setting, ["codex"])).toBe("Sonnet, medium");
  });

  it("lists the models set on the shown providers, in their order", () => {
    const setting = { ...EMPTY_MODEL_TIERS.light, t3, cli: { "claude-code": "sonnet", codex: "  " } };
    expect(modelSummary(setting, ["t3", "claude-code", "codex"])).toBe("GPT-5.4 · sonnet");
    expect(modelSummary(setting, ["codex"])).toBe("Provider defaults");
  });
});

describe("withT3DefaultRows", () => {
  const tab = (id: string) => ({
    id,
    label: id,
    icon: { kind: "t3code" } as const,
    disabledReason: null,
    notice: null,
    warning: null,
    settingsTarget: null,
    typed: false,
  });
  const row = (tabId: string, key: string) => ({
    key,
    tab: tabId,
    icon: { kind: "t3code" } as const,
    name: key,
    value: key,
    detail: null,
    badge: null,
    isLegacy: false,
    favorite: false,
    disabledReason: null,
    closes: true,
  });

  it("puts a default row first in each provider tab, skipping Favorites, and selects the first when nothing is", () => {
    const model = {
      tabs: [tab("favorites"), tab("anthropic"), tab("openai")],
      rows: [row("anthropic", "a1"), row("openai", "o1")],
      selectedKey: null,
    };
    const next = withT3DefaultRows(model, "Default model");
    expect(next.rows.map((r) => r.key)).toEqual(["t3default:anthropic", "a1", "t3default:openai", "o1"]);
    expect(next.rows[0]).toMatchObject({ name: "Default model", tab: "anthropic", closes: true });
    expect(next.selectedKey).toBe("t3default:anthropic");
    expect(isT3DefaultKey(next.selectedKey!)).toBe(true);
    expect(isT3DefaultKey("a1")).toBe(false);
  });

  it("selects nothing for a saved model the catalog no longer lists", () => {
    const model = { tabs: [tab("openai")], rows: [row("openai", "o1")], selectedKey: null };
    expect(withT3DefaultRows(model, "Default model", true).selectedKey).toBeNull();
  });

  it("keeps a saved selection", () => {
    const model = { tabs: [tab("openai")], rows: [row("openai", "o1")], selectedKey: "o1" };
    expect(withT3DefaultRows(model, "Default model").selectedKey).toBe("o1");
  });
});

describe("t3PlaceholderLabel", () => {
  it("says what stands in for the picker", () => {
    expect(t3PlaceholderLabel(false, null, null)).toBe("Not connected");
    expect(t3PlaceholderLabel(false, "boom", "GPT-5.4")).toBe("GPT-5.4");
    expect(t3PlaceholderLabel(true, null, null)).toBe("Loading models…");
    expect(t3PlaceholderLabel(true, null, "GPT-5.4")).toBe("GPT-5.4");
    expect(t3PlaceholderLabel(true, "Catalog failed", "GPT-5.4")).toBe("Catalog failed");
  });
});
