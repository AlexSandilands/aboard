import { describe, expect, it } from "vitest";
import {
  automationOfTarget,
  sailTabOf,
  editorListSection,
  isEditorPath,
  isSettingsGroup,
  parseSettingsTarget,
  providerOfTarget,
  redirectSettingsTarget,
  sectionOf,
  SETTINGS_GROUPS,
  settingsGroup,
  settingsPaletteEntries,
  visibleSections,
} from "./settingsNav.logic";

describe("SETTINGS_GROUPS", () => {
  it("gives every section a unique id under its group", () => {
    const ids = SETTINGS_GROUPS.flatMap((group) => group.sections.map((s) => s.id));
    expect(new Set(ids).size).toBe(ids.length);
    for (const group of SETTINGS_GROUPS) {
      for (const section of group.sections) expect(section.id.startsWith(`${group.id}.`)).toBe(true);
    }
  });
});

describe("parseSettingsTarget", () => {
  it("splits a target into its group and the anchor to scroll to", () => {
    expect(parseSettingsTarget("tasks")).toEqual({ group: "tasks", anchor: null });
    expect(parseSettingsTarget("tasks.review")).toEqual({ group: "tasks", anchor: "tasks.review" });
    expect(parseSettingsTarget("agents.providers.claude-code.cli-path")).toEqual({
      group: "agents",
      anchor: "agents.providers.claude-code.cli-path",
    });
  });

  it("reads a target on the old Providers and Models pages as the one on Agents", () => {
    expect(redirectSettingsTarget("providers")).toBe("agents.providers");
    expect(redirectSettingsTarget("providers.codex.cli-path")).toBe("agents.providers.codex.cli-path");
    expect(redirectSettingsTarget("models")).toBe("agents.models");
    expect(redirectSettingsTarget("models.custom.list")).toBe("agents.models.custom.list");
    expect(redirectSettingsTarget("models.operations.reviewer")).toBe("agents.operations.reviewer");
    expect(redirectSettingsTarget("modelsx")).toBe("modelsx");
  });

  it("reads a target from before Providers had its own page as the one it moved to", () => {
    expect(parseSettingsTarget("integrations.claude-code.cli-path")).toEqual({
      group: "agents",
      anchor: "agents.providers.claude-code.cli-path",
    });
    // A provider the board no longer offers lands on the Providers section.
    expect(redirectSettingsTarget("integrations.copilot")).toBe("agents.providers");
    expect(redirectSettingsTarget("integrations.copilot.cli-path")).toBe("agents.providers");
    // Status, MCP and pairing rows went with each machine's card, which the CLI path row opens.
    expect(redirectSettingsTarget("integrations.t3-code.connection")).toBe("agents.providers.t3-code");
    expect(redirectSettingsTarget("agents.providers.t3-code.pairing")).toBe("agents.providers.t3-code");
    expect(redirectSettingsTarget("integrations.codex.status")).toBe("agents.providers.codex.cli-path");
    expect(redirectSettingsTarget("agents.providers.claude-code.mcp")).toBe("agents.providers.claude-code.cli-path");
    expect(redirectSettingsTarget("agents.providers.t3-code.open-links-in")).toBe(
      "agents.providers.t3-code.open-links-in",
    );
    // What stayed in Integrations stays put, and a lookalike prefix isn't moved.
    expect(redirectSettingsTarget("integrations.github.poll-prs")).toBe("integrations.github.poll-prs");
    expect(redirectSettingsTarget("integrations.codexes")).toBe("integrations.codexes");
  });

  it("rejects a target outside the groups", () => {
    expect(parseSettingsTarget("nope.thing")).toBeNull();
    expect(isSettingsGroup("nope")).toBe(false);
    expect(isSettingsGroup("project")).toBe(true);
  });
});

describe("sectionOf", () => {
  it("maps a section or a row inside it to the section", () => {
    expect(sectionOf("sail.automations")?.label).toBe("Automations");
    expect(sectionOf("sail.limits.quiet-hours")?.id).toBe("sail.limits");
    expect(sectionOf("agents.providers.claude-code.cli-path")?.id).toBe("agents.providers");
  });

  it("doesn't match a section whose id is only a prefix of another word", () => {
    expect(sectionOf("tasks.reviewer")).toBeNull();
    expect(sectionOf("unknown")).toBeNull();
  });
});

describe("providers in the list", () => {
  it("reads the provider a target is about", () => {
    expect(providerOfTarget("agents.providers.codex.cli-path")).toBe("codex");
    expect(providerOfTarget("agents.providers.copilot-cli")).toBe("copilot-cli");
    expect(providerOfTarget("agents.providers")).toBeNull();
    expect(providerOfTarget("agents.providers.gemini")).toBeNull();
    expect(providerOfTarget("agents.models.codex")).toBeNull();
    expect(providerOfTarget("tasks.codex")).toBeNull();
    expect(providerOfTarget(null)).toBeNull();
  });

  it("shows only Providers and Custom hand-offs on Agents until one is added, and every other group's sections", () => {
    const agents = settingsGroup("agents");
    // No provider can be added yet, but a machine starts the custom hand-offs.
    expect(visibleSections(agents, []).map((s) => s.id)).toEqual(["agents.providers", "agents.handoffs"]);
    expect(visibleSections(agents, [{ id: "codex" }]).map((s) => s.id)).toEqual([
      "agents.providers",
      "agents.models",
      "agents.handoffs",
      "agents.skills",
      "agents.operations",
    ]);
    expect(visibleSections(settingsGroup("tasks"), undefined)).toBe(settingsGroup("tasks").sections);
  });

  it("shows Board's Desktop app only in the desktop shell", () => {
    const board = settingsGroup("board");
    expect(visibleSections(board, undefined).map((s) => s.id)).not.toContain("board.desktop");
    expect(visibleSections(board, undefined, true).map((s) => s.id)).toContain("board.desktop");
  });

  it("shows the board's Time zone, in the nav and the palette", () => {
    expect(visibleSections(settingsGroup("board"), undefined).map((s) => s.id)).toContain("board.time-zone");
    expect(settingsPaletteEntries().map((e) => e.target)).toContain("board.time-zone");
  });

  it("shows Devices right below Fleet, then Boards, then Move server", () => {
    const ids = visibleSections(settingsGroup("server"), undefined).map((s) => s.id);
    const after = (id: string) => ids[ids.indexOf(id) + 1];
    expect([after("server.fleet"), after("server.devices"), after("server.boards")]).toEqual([
      "server.devices",
      "server.boards",
      "server.moves",
    ]);
    expect(settingsPaletteEntries().map((e) => e.target)).toContain("server.devices");
  });

  it("shows a project's checks, which its machines run and propose", () => {
    expect(visibleSections(settingsGroup("project"), undefined).map((s) => s.id)).toContain("project.checks");
    expect(settingsPaletteEntries().map((e) => e.target)).toContain("project.checks");
  });
});

describe("editorListSection", () => {
  it("returns each editor to the section listing what it edits", () => {
    expect(editorListSection("tasks")).toBe("tasks.new-tasks");
    expect(editorListSection("sail")).toBe("sail.automations");
    // The rule editor's path is under project/, but the rules are listed in the Recurring tasks automation.
    expect(editorListSection("project")).toBe("sail.automations.recurring");
    expect(editorListSection("board")).toBe("board");
  });

  it("names sections that exist", () => {
    for (const group of ["tasks", "sail"] as const) {
      expect(sectionOf(editorListSection(group))?.id).toBe(editorListSection(group));
    }
    expect(sectionOf(editorListSection("project"))?.id).toBe("sail.automations");
  });
});

describe("settingsPaletteEntries", () => {
  it("has an entry per group and per section, groups marked", () => {
    const entries = settingsPaletteEntries();
    expect(entries.filter((e) => e.isGroup).map((e) => e.title)).toEqual([
      "Settings: Board",
      "Settings: Keybindings",
      "Settings: Tasks",
      "Settings: Agents",
      "Settings: Sail",
      "Settings: Integrations",
      "Settings: Server",
      "Settings: Projects",
    ]);
    const review = entries.find((e) => e.target === "tasks.review");
    expect(review).toMatchObject({ title: "Settings: Review", isGroup: false });
    expect(review?.searchTerms).toContain("Tasks");
    // No second "Settings: Sail" for the Sail page's own section.
    expect(entries.filter((e) => e.title === "Settings: Sail")).toHaveLength(1);
    expect(entries.filter((e) => e.title === "Settings: Models")).toHaveLength(1);
  });

  it("sends the model settings that moved to where they are now", () => {
    expect(redirectSettingsTarget("models.tiers.custom")).toBe("agents.models.custom.list");
    expect(redirectSettingsTarget("models.tiers")).toBe("agents.models.tiers.list");
    expect(redirectSettingsTarget("models.tiers.custom.codex61")).toBe("agents.models.custom.codex61");
    expect(redirectSettingsTarget("tasks.review.model")).toBe("agents.operations.reviewer");
    expect(redirectSettingsTarget("tasks.new-tasks.import-model")).toBe("agents.operations.issueImport");
    expect(parseSettingsTarget("project.review-skill.model")).toEqual({
      group: "project",
      anchor: "project.overrides.reviewer",
    });
    expect(redirectSettingsTarget("tasks.review.rounds")).toBe("tasks.review.rounds");
  });

  it("sends the project page's old sections to its overrides", () => {
    expect(redirectSettingsTarget("project.plan-skill.skill")).toBe("project.overrides.plan-skill");
    expect(redirectSettingsTarget("project.plan-skill")).toBe("project.overrides");
    expect(redirectSettingsTarget("project.review-skill.skill")).toBe("project.overrides.review-skill");
    expect(redirectSettingsTarget("project.models.reviewer")).toBe("project.overrides.reviewer");
    expect(redirectSettingsTarget("project.models")).toBe("project.overrides");
    expect(redirectSettingsTarget("project.recurring")).toBe("sail.automations.recurring");
    expect(redirectSettingsTarget("project.recurring.rules")).toBe("sail.automations.recurring");
    // What stays on the project page doesn't move.
    expect(redirectSettingsTarget("project.general.name")).toBe("project.general.name");
    expect(redirectSettingsTarget("project.danger-zone")).toBe("project.danger-zone");
  });

  it("sends a board row a project overrides, in that project's scope, to the project's row", () => {
    expect(redirectSettingsTarget("tasks.planning.skill", "p1")).toBe("project.overrides.plan-skill");
    expect(redirectSettingsTarget("agents.operations.reviewer", "p1")).toBe("project.overrides.reviewer");
    // Through an older move too.
    expect(redirectSettingsTarget("tasks.review.model", "p1")).toBe("project.overrides.reviewer");
    expect(parseSettingsTarget("tasks.planning.skill", "p1")).toEqual({
      group: "project",
      anchor: "project.overrides.plan-skill",
    });
    // Without a project they are the board's rows, and other rows stay where they are.
    expect(redirectSettingsTarget("tasks.planning.skill")).toBe("tasks.planning.skill");
    expect(redirectSettingsTarget("tasks.review.rounds", "p1")).toBe("tasks.review.rounds");
    expect(redirectSettingsTarget("sail.limits.variables.list", "p1")).toBe("sail.limits.variables.list");
  });
});

describe("the Server group", () => {
  it("reads targets from when its sections were in Integrations", () => {
    expect(parseSettingsTarget("integrations.fleet")).toEqual({ group: "server", anchor: "server.fleet" });
    expect(redirectSettingsTarget("integrations.devices.add")).toBe("server.devices.add");
    expect(redirectSettingsTarget("integrations.boards.files")).toBe("server.boards.files");
    expect(redirectSettingsTarget("integrations.server.move")).toBe("server.moves.move");
    expect(redirectSettingsTarget("integrations.terminal")).toBe("integrations");
    expect(redirectSettingsTarget("integrations.github.app")).toBe("integrations.github.app");
  });
});

describe("the Sail tabs", () => {
  it("doesn't read targets from before the rename (ADR 0024)", () => {
    expect(redirectSettingsTarget("autopilot.limits.quiet-hours")).toBe("autopilot.limits.quiet-hours");
    expect(parseSettingsTarget("autopilot.automations")).toBeNull();
    expect(parseSettingsTarget("server.fleet")).toEqual({ group: "server", anchor: "server.fleet" });
  });

  it("knows which tab a target is on", () => {
    expect(sailTabOf("sail.limits.quiet-hours")).toBe("limits");
    expect(sailTabOf("sail.runs")).toBe("runs");
    expect(sailTabOf("sail.automations.fix_prs")).toBe("automations");
    expect(sailTabOf("sail.limitsx")).toBe("automations");
    expect(sailTabOf(null)).toBe("automations");
  });

  it("reads the automation a target picks, but not the tab's own rows", () => {
    expect(automationOfTarget("sail.automations.review_prs")).toBe("review_prs");
    expect(automationOfTarget("sail.automations.custom:abc")).toBe("custom:abc");
    expect(automationOfTarget("sail.automations.pause-sail")).toBeNull();
    expect(automationOfTarget("sail.automations")).toBeNull();
    expect(automationOfTarget("sail.limits.preview-everything")).toBeNull();
  });

  it("counts the Runs and Limits tabs as pages, not editors", () => {
    expect(isEditorPath("/settings/sail")).toBe(false);
    expect(isEditorPath("/settings/sail/limits")).toBe(false);
    expect(isEditorPath("/settings/sail/runs/all")).toBe(false);
    expect(isEditorPath("/settings/sail/custom/new")).toBe(true);
    expect(isEditorPath("/settings/tasks/templates/new")).toBe(true);
  });
});
