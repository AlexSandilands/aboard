import { describe, expect, it } from "vitest";
import type { MachineBoardAccess, ProviderBoardAccess } from "@repo/contracts";
import { marksLabel, pageMarks, providerTrouble, settingsMark, waitingCounts } from "./waiting.logic";

describe("waitingCounts", () => {
  it("has no entry for a page with nothing waiting, as on a device that can't answer an ask", () => {
    expect(waitingCounts({ suggestions: 0, asks: 0 })).toEqual({});
  });

  it("counts the devices that ask on Sign-in & devices, and open suggestions on Skills", () => {
    expect(waitingCounts({ suggestions: 0, asks: 1 })).toEqual({ devices: 1 });
    expect(waitingCounts({ suggestions: 3, asks: 2 })).toEqual({ skills: 3, devices: 2 });
  });
});

describe("settingsMark", () => {
  it("is nothing while nothing waits and everything is set up", () => {
    expect(settingsMark({ asks: 0, notSetUp: false, trouble: null })).toBeNull();
  });

  it("names the devices that ask, one or two", () => {
    expect(settingsMark({ asks: 1, notSetUp: false, trouble: null })).toEqual({
      tone: "info",
      label: "a device asks to manage Cortex",
    });
    expect(settingsMark({ asks: 2, notSetUp: false, trouble: null })).toEqual({
      tone: "info",
      label: "2 devices ask to manage Cortex",
    });
  });

  it("shows an ask over what isn't set up, and says both", () => {
    expect(settingsMark({ asks: 0, notSetUp: true, trouble: null })).toEqual({
      tone: "warning",
      label: "not everything is set up yet",
    });
    expect(settingsMark({ asks: 1, notSetUp: true, trouble: null })).toEqual({
      tone: "info",
      label: "a device asks to manage Cortex, not everything is set up yet",
    });
  });

  it("says what is wrong with an agent, after what isn't set up", () => {
    const trouble = "Codex on bluesun has no board access";
    expect(settingsMark({ asks: 0, notSetUp: false, trouble })).toEqual({ tone: "warning", label: trouble });
    expect(settingsMark({ asks: 1, notSetUp: true, trouble })?.label).toBe(
      `a device asks to manage Cortex, not everything is set up yet, ${trouble}`,
    );
  });
});

describe("providerTrouble", () => {
  const on = (machineName: string, ...providers: Partial<ProviderBoardAccess>[]) =>
    ({ machineName, providers }) as MachineBoardAccess;
  const codex = { provider: "codex", quiet: [] } satisfies Partial<ProviderBoardAccess>;

  it("names the one agent and what is wrong, and counts several", () => {
    expect(providerTrouble([on("bluesun", { ...codex, attention: ["board"] })])).toBe(
      "Codex on bluesun has no board access",
    );
    expect(providerTrouble([on("bluesun", { ...codex, attention: ["login"] })])).toBe(
      "Codex on bluesun isn't signed in",
    );
    expect(providerTrouble([on("bluesun", { ...codex, attention: ["cli"] })])).toBe("Codex on bluesun doesn't work");
    const both = [on("bluesun", { ...codex, attention: ["board"] }), on("engine", { ...codex, attention: ["cli"] })];
    expect(providerTrouble(both)).toBe("2 agents on your machines need attention");
  });

  it("is nothing for what is fine or was silenced", () => {
    expect(providerTrouble([])).toBeNull();
    expect(providerTrouble([on("bluesun", { ...codex, attention: [] })])).toBeNull();
    expect(providerTrouble([on("bluesun", { ...codex, attention: ["board"], quiet: ["board"] })])).toBeNull();
    const both = { ...codex, attention: ["login", "board"] } satisfies Partial<ProviderBoardAccess>;
    expect(providerTrouble([on("bluesun", { ...both, quiet: ["login"] })])).toBe(
      "Codex on bluesun has no board access",
    );
    expect(providerTrouble([on("bluesun", { ...both, quiet: ["login", "board"] })])).toBeNull();
  });
});

describe("pageMarks", () => {
  it("puts an agent's trouble on Providers, unless none was ever set up", () => {
    expect([...pageMarks(new Set(["projects"]), "Codex")]).toEqual([
      ["projects", "Not set up yet"],
      ["providers", "Codex"],
    ]);
    expect([...pageMarks(new Set(["providers"]), "Codex")]).toEqual([["providers", "Not set up yet"]]);
    expect(pageMarks(new Set(), null).size).toBe(0);
  });

  it("is said in one label where the pages are behind a menu", () => {
    expect(marksLabel(pageMarks(new Set(["projects", "backups"]), "Codex on bluesun doesn't work"))).toBe(
      "Some pages aren't set up yet. Codex on bluesun doesn't work",
    );
    expect(marksLabel(new Map())).toBeNull();
  });
});
