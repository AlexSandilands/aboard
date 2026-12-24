import type { SailAutomation, SailScopeEntry } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  advancedChangedCount,
  advancedFieldNames,
  fieldChanged,
  fieldDefault,
  agentSummary,
  automationReach,
  groupAutomations,
  isOffEverywhere,
  lastRunText,
  rowSubline,
  selectedAutomation,
  splitAgentFields,
  statusLine,
  staysOnText,
  switchState,
  onInProjectsText,
  projectsStatus,
  whereText,
} from "./automationList.logic";

const entry = (automation: string, enabled: boolean): SailScopeEntry => ({
  automation,
  mode: "inherit",
  config: {},
  lastOnMode: null,
  enabled,
  preview: false,
  source: enabled ? "board" : "default",
  effectiveConfig: {},
});

describe("groupAutomations", () => {
  it("lists the groups in order, keeps the catalogue's order inside each and leaves out empty ones", () => {
    const item = (key: string, group: SailAutomation["group"]) => ({ automation: { key, group } });
    const groups = groupAutomations([
      item("archive", "upkeep"),
      item("custom:1", "yours"),
      item("start", "ship"),
      item("unstick", "upkeep"),
    ]);
    expect(groups.map((g) => [g.label, g.items.map((i) => i.automation.key)])).toEqual([
      ["Ship work", ["start"]],
      ["Upkeep", ["archive", "unstick"]],
      ["Yours", ["custom:1"]],
    ]);
  });
});

describe("where an automation is on", () => {
  const projects = (on: boolean[]) => on.map((enabled, i) => ({ title: `p${i + 1}`, entries: [entry("a", enabled)] }));

  it("names the projects it is on in, or every project", () => {
    expect(whereText(automationReach("a", entry("a", true), projects([true, true, true])))).toBe("every project");
    expect(whereText(automationReach("a", entry("a", false), projects([true, false, false])))).toBe("p1");
    expect(whereText(automationReach("a", entry("a", false), projects([true, true, true, true, false])))).toBe(
      "p1, p2 +2",
    );
    // One you add later follows it too.
    expect(whereText(automationReach("a", entry("a", true), []))).toBe("every project");
    expect(whereText(automationReach("a", entry("a", true), projects([false, false])))).toBe(
      "no project of this board",
    );
  });

  it("names the projects it only previews apart from those it runs in", () => {
    const preview = (title: string): { title: string; entries: SailScopeEntry[] } => ({
      title,
      entries: [{ ...entry("a", true), preview: true }],
    });
    const reach = automationReach("a", entry("a", true), [...projects([true]), preview("docs")]);
    expect(reach.previewProjects).toEqual(["docs"]);
    expect(projectsStatus(reach)).toBe("On in p1 · Preview in docs");
    expect(projectsStatus({ projects: ["docs"], previewProjects: ["docs"] })).toBe("Preview in docs");
    expect(projectsStatus({ projects: [], previewProjects: [] })).toBe("On in no project");
  });

  it("dims a row only when the automation is off for all projects and in each of them", () => {
    expect(isOffEverywhere(automationReach("a", entry("a", false), projects([false, false])))).toBe(true);
    // Switched on for one project only: not off, though the switch for all of them is.
    expect(isOffEverywhere(automationReach("a", entry("a", false), projects([false, true])))).toBe(false);
    // On for all projects with none yet.
    expect(isOffEverywhere(automationReach("a", entry("a", true), []))).toBe(false);
    // A project whose scope is still loading counts as off.
    expect(isOffEverywhere(automationReach("a", undefined, [{ title: "p", entries: undefined }]))).toBe(true);
  });

  it("says Off under a dimmed row, and where and the last run under one that is plainly on", () => {
    const now = Date.parse("2026-11-07T12:00:00Z");
    const off = automationReach("a", entry("a", false), projects([false]));
    expect(rowSubline(off, undefined, { nowMs: now })).toEqual({ word: null, sep: "", text: "Off" });
    expect(statusLine(off)).toBe("Off");
    const on = automationReach("a", entry("a", true), projects([true, true]));
    expect(rowSubline(on, undefined, { nowMs: now })).toEqual({
      word: null,
      sep: "",
      text: "every project · no runs yet",
    });
    expect(statusLine(on)).toBe("On · every project");
    expect(lastRunText({ automation: "a", status: "succeeded", at: "2026-11-07T09:00:00Z" }, now)).toBe("✓ 3h");
  });

  it("leads the subline with the state the switch can't show, in words", () => {
    const now = Date.parse("2026-11-07T12:00:00Z");
    const on = automationReach("a", entry("a", true), projects([true, true]));
    const failed = { automation: "a", status: "failed" as const, at: "2026-11-07T11:57:00Z" };
    expect(rowSubline(on, failed, { nowMs: now })).toEqual({
      word: { text: "Last run failed", tone: "danger" },
      sep: " · ",
      text: "3m ago",
    });
    expect(rowSubline(on, undefined, { nowMs: now, preview: true })).toEqual({
      word: { text: "Preview", tone: "warning" },
      sep: " · ",
      text: "every project · no runs yet",
    });
    // Paused beats Preview and a failed run: it is what stops it running.
    expect(rowSubline(on, failed, { nowMs: now, preview: true, paused: "Paused in storefront" })).toEqual({
      word: { text: "Paused", tone: "warning" },
      sep: " ",
      text: "in storefront",
    });
    // Recurring tasks has no switch, so only its last run.
    expect(rowSubline(off3(), undefined, { nowMs: now, switchless: true }).text).toBe("no runs yet");
  });

  it("reads as mixed when it is off for all projects and some set their own On, in the subline and status too", () => {
    const now = Date.parse("2026-11-07T12:00:00Z");
    const mixed = automationReach("a", entry("a", false), projects([true, true, true, true, true]));
    expect(switchState(mixed)).toBe("mixed");
    expect(switchState(automationReach("a", entry("a", true), projects([true])))).toBe("on");
    expect(switchState(off3())).toBe("off");
    expect(rowSubline(mixed, undefined, { nowMs: now }).text).toBe("On in 5 projects · no runs yet");
    expect(statusLine(mixed)).toBe("On in 5 projects · Off for the rest");
    expect(onInProjectsText({ projects: ["storefront"], previewProjects: [], elsewhere: [] })).toBe("On in storefront");
  });

  it("names projects only in Preview as Preview, not On, while it is off for the rest", () => {
    const preview = (title: string): { title: string; entries: SailScopeEntry[] } => ({
      title,
      entries: [{ ...entry("a", true), preview: true }],
    });
    const onlyPreview = automationReach("a", entry("a", false), [preview("docs")]);
    expect(statusLine(onlyPreview)).toBe("Preview in docs · Off for the rest");
    expect(rowSubline(onlyPreview, undefined).text).toBe("Preview in docs · no runs yet");
    const both = automationReach("a", entry("a", false), [...projects([true, true]), preview("docs")]);
    expect(onInProjectsText(both)).toBe("On in 2 projects · Preview in docs");
  });
});

describe("an automation that another board's projects have on themselves", () => {
  const there = (board: string, preview = false, automation = "a") => ({ automation, board, preview });
  const reach = (board: boolean, here: boolean, ...elsewhere: ReturnType<typeof there>[]) =>
    automationReach("a", entry("a", board), [{ title: "storefront", entries: [entry("a", here)] }], elsewhere);

  it("isn't off everywhere, and says where it is on, though the switch here is off", () => {
    const off = reach(false, false, there("Personal"), there("Work", false, "b"));
    expect(isOffEverywhere(off)).toBe(false);
    // A click on a mixed switch turns off, which wouldn't reach the other board.
    expect(switchState(off)).toBe("off");
    expect(rowSubline(off, undefined).text).toBe("On in projects of Personal · no runs yet");
    expect(statusLine(off)).toBe("On in projects of Personal · Off for the rest");
    expect(isOffEverywhere(reach(false, false, there("Work", false, "b")))).toBe(true);
  });

  it("is named after this board's projects, with those only in Preview apart", () => {
    expect(onInProjectsText(reach(false, true, there("Personal"), there("Work", true)))).toBe(
      "On in storefront · On in projects of Personal · Preview in projects of Work",
    );
    expect(onInProjectsText(reach(false, false, there("A"), there("B")))).toBe("On in projects of A and B");
    expect(onInProjectsText(reach(false, false, there("A"), there("B"), there("C")))).toBe(
      "On in projects of 3 other boards",
    );
  });

  it("is said to be On there while it is in Preview here", () => {
    const preview = { preview: true };
    const live = reach(true, true, there("Personal"), there("Work", true));
    expect(rowSubline(live, undefined, preview)).toMatchObject({
      word: { text: "Preview" },
      text: "On in projects of Personal · no runs yet",
    });
    expect(statusLine(live, true)).toBe("Preview · storefront · On in projects of Personal");
    // Only in Preview there too, or On here: nothing more happens than the word says.
    expect(statusLine(reach(true, true, there("Work", true)), true)).toBe("Preview · storefront");
    expect(statusLine(live)).toBe("On · storefront");
  });

  it("is said to stay on there before it is switched off here", () => {
    expect(staysOnText([])).toBeNull();
    expect(staysOnText([there("Personal")])).toBe(
      'It stays on in projects of the board "Personal", which set their own: switch it off on that board.',
    );
    expect(staysOnText([there("Personal", true), there("Work", true)], "Review PRs")).toBe(
      'Review PRs stays in Preview in projects of the boards "Personal", "Work", which set their own: switch it off on those boards.',
    );
  });
});

const off3 = () => automationReach("a", entry("a", false), [{ title: "p", entries: [entry("a", false)] }]);

describe("advanced fields against their defaults", () => {
  const budget = { key: "budgetUsd", label: "Headless budget", kind: "number" as const, unit: "USD" };
  const model = { key: "model", label: "Model", kind: "model" as const };
  const automation = {
    fields: [
      { key: "days", label: "Days", kind: "number" as const, tier: "essential" as const },
      budget,
      model,
      { key: "skill", label: "Skill", kind: "skill" as const, tier: "advanced" as const },
    ],
    defaults: { days: 14, budgetUsd: 5, skill: { source: "builtin" } },
  };
  // Agent controls' defaults beat the automation's own.
  const agentDefaults = { budgetUsd: 10 };

  it("counts what is set here and differs from its default, the board's agent default for the agent's keys", () => {
    expect(advancedChangedCount(automation, {}, agentDefaults)).toBe(0);
    // Set by hand to the default: unchanged.
    expect(advancedChangedCount(automation, { budgetUsd: 10, model: "inherit" }, agentDefaults)).toBe(0);
    expect(advancedChangedCount(automation, { budgetUsd: 5 }, agentDefaults)).toBe(1);
    expect(
      advancedChangedCount(
        automation,
        { budgetUsd: 7, model: { tier: "deep" }, skill: { source: "global", name: "mine" } },
        agentDefaults,
      ),
    ).toBe(3);
    expect(fieldChanged(automation, budget, { budgetUsd: 10 }, agentDefaults)).toBe(false);
    expect(fieldDefault(automation, budget, agentDefaults)).toBe(10);
    expect(fieldDefault(automation, model)).toBe("inherit");
  });

  it("ignores essential fields, which show anyway", () => {
    expect(advancedChangedCount(automation, { days: 30 })).toBe(0);
  });
});

describe("selectedAutomation", () => {
  it("picks the one asked for when it exists, else the first", () => {
    expect(selectedAutomation(["a", "b"], "b")).toBe("b");
    expect(selectedAutomation(["a", "b"], "gone")).toBe("a");
    expect(selectedAutomation(["a", "b"], undefined)).toBe("a");
    expect(selectedAutomation([], "a")).toBeNull();
  });
});

describe("agent fields", () => {
  const fields = [
    { key: "skill", label: "Review skill", kind: "skill" as const },
    { key: "runner", label: "Runner", kind: "select" as const },
    { key: "modelChoice", label: "Model", kind: "model" as const },
    { key: "budgetUsd", label: "Budget", kind: "number" as const },
    { key: "timeoutMinutes", label: "Timeout", kind: "number" as const },
  ];

  it("splits out the model and the fields the board's agent defaults cover", () => {
    const { model, runner, rest } = splitAgentFields(fields);
    expect(model?.key).toBe("modelChoice");
    expect(runner.map((f) => f.key)).toEqual(["runner", "budgetUsd", "timeoutMinutes"]);
    expect(rest.map((f) => f.key)).toEqual(["skill"]);
    expect(advancedFieldNames(fields)).toEqual(["Agent", "Review skill"]);
    expect(advancedFieldNames([fields[0]!])).toEqual(["Review skill"]);
  });

  it("summarises the effective values, and T3 access only when it isn't T3's default", () => {
    const keys = [{ key: "runner" }, { key: "budgetUsd" }, { key: "timeoutMinutes" }, { key: "t3Access" }];
    expect(agentSummary(keys, { runner: "auto", budgetUsd: 5, timeoutMinutes: 60, t3Access: "default" })).toBe(
      "Auto · $5 · 60 min",
    );
    expect(agentSummary(keys, { runner: "headless", budgetUsd: 2.5, timeoutMinutes: 20, t3Access: "auto" })).toMatch(
      /^Headless · \$2\.50 · 20 min · T3: /,
    );
  });
});
