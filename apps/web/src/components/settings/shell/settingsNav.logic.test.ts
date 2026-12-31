import { boardAccessRowId } from "../providers.logic";
import { describe, expect, it } from "vitest";
import {
  automationOfTarget,
  editorListSection,
  FIRST_SETTINGS_PAGE,
  isEditorPath,
  isManagersPage,
  isPageShown,
  isTargetShown,
  isRunsTarget,
  isSettingsPage,
  movedSettingsPath,
  needsCredentials,
  pageInstead,
  pageOfPath,
  parseSettingsTarget,
  isProviderItem,
  isProviderMachineRow,
  providerOfTarget,
  redirectSettingsTarget,
  sectionOf,
  SETTINGS_GROUPS,
  SETTINGS_PAGE_IDS,
  SETTINGS_PAGES,
  settingsCrumbs,
  settingsPaletteEntries,
  settingsRedirect,
} from "./settingsNav.logic";

describe("SETTINGS_GROUPS", () => {
  it("has every page once, in the sidebar's order, under five headings", () => {
    expect(SETTINGS_GROUPS.map((group) => group.label)).toEqual(["App", "Workflow", "Agents", "Sail", "Server"]);
    expect(SETTINGS_PAGES.map((page) => page.id)).toEqual([...SETTINGS_PAGE_IDS]);
    expect(SETTINGS_PAGES[0]!.id).toBe(FIRST_SETTINGS_PAGE);
  });

  it("gives every section a unique id, and every row one place", () => {
    const ids = SETTINGS_PAGES.flatMap((page) => page.sections.flatMap((s) => [s.id, ...s.rows]));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("gives every page a section, and a single section the page's name", () => {
    expect(SETTINGS_PAGES.filter((page) => page.sections.length === 0)).toEqual([]);
    const alone = SETTINGS_PAGES.filter((page) => page.sections.length === 1);
    expect(alone.map((page) => page.sections[0]!.label)).toEqual(alone.map((page) => page.label));
  });
});

describe("parseSettingsTarget", () => {
  it("splits a target into its page and the anchor to scroll to", () => {
    expect(parseSettingsTarget("tasks")).toEqual({ page: "tasks", anchor: null });
    expect(parseSettingsTarget("tasks.review")).toEqual({ page: "tasks", anchor: "tasks.review" });
    expect(parseSettingsTarget("agents.providers.claude-code.cli-path")).toEqual({
      page: "providers",
      anchor: "agents.providers.claude-code.cli-path",
    });
  });

  it("finds the page of a section that left the page its id names", () => {
    const page = (target: string) => parseSettingsTarget(target)?.page;
    expect(page("board.appearance.theme")).toBe("appearance");
    expect(page("board.notifications")).toBe("general");
    expect(page("board.time-zone")).toBe("cortex");
    expect(page("tasks.suggestions")).toBe("skills");
    expect(page("sail.limits.timeout")).toBe("agent-controls");
    expect(page("server.devices.add")).toBe("devices");
    // Sections that were split: the backups, the archived projects and the deleted tasks; the two halves of New tasks.
    expect(page("board.data.backup-restore")).toBe("backups");
    // Rows the page had until there was one backup for every board.
    expect(page("board.data.backup-interval")).toBe("backups");
    expect(page("board.data.machine-name")).toBe("backups");
    expect(page("board.data.archived-projects")).toBe("projects");
    expect(page("board.data.trash-retention")).toBe("tasks");
    expect(page("tasks.new-tasks.import-enabled")).toBe("source-control");
  });

  it("opens the old groups on the page that took their first section", () => {
    const page = (target: string) => parseSettingsTarget(target);
    expect(page("board")).toEqual({ page: "general", anchor: null });
    expect(page("agents")).toEqual({ page: "providers", anchor: null });
    expect(page("sail")).toEqual({ page: "automations", anchor: null });
    expect(page("integrations")).toEqual({ page: "source-control", anchor: null });
    expect(page("server")).toEqual({ page: "cortex", anchor: null });
    expect(page("project")).toEqual({ page: "projects", anchor: null });
    expect(page("board.data")).toEqual({ page: "backups", anchor: "board.data.backup" });
    expect(page("tasks.new-tasks")).toEqual({ page: "tasks", anchor: null });
  });

  it("reads a target on the old Providers and Models pages as the one it is now", () => {
    expect(redirectSettingsTarget("providers")).toBe("providers");
    expect(redirectSettingsTarget("providers.codex.cli-path")).toBe("agents.providers.codex.cli-path");
    expect(redirectSettingsTarget("models")).toBe("models");
    expect(redirectSettingsTarget("models.custom.list")).toBe("agents.models.custom.list");
    expect(redirectSettingsTarget("models.operations.reviewer")).toBe("agents.operations.reviewer");
    expect(redirectSettingsTarget("modelsx")).toBe("modelsx");
  });

  it("reads a target from before Providers had its own page as the one it moved to", () => {
    expect(parseSettingsTarget("integrations.claude-code.cli-path")).toEqual({
      page: "providers",
      anchor: "agents.providers.claude-code.cli-path",
    });
    // A provider the board no longer offers lands on the Providers section.
    expect(redirectSettingsTarget("integrations.copilot")).toBe("agents.providers");
    expect(redirectSettingsTarget("integrations.copilot.cli-path")).toBe("agents.providers");
    // Status, MCP and pairing rows went with each machine's card, which the CLI path row opens.
    expect(redirectSettingsTarget("integrations.t3-code.connection")).toBe("agents.providers.t3-code.connection");
    expect(redirectSettingsTarget("agents.providers.t3-code.pairing")).toBe("agents.providers.t3-code.connection");
    expect(redirectSettingsTarget("integrations.codex.status")).toBe("agents.providers.codex.cli-path");
    expect(redirectSettingsTarget("agents.providers.claude-code.mcp")).toBe("agents.providers.claude-code.mcp");
    expect(redirectSettingsTarget("agents.providers.t3-code.open-links-in")).toBe(
      "agents.providers.t3-code.open-links-in",
    );
    // What stayed where it was isn't moved, and a lookalike prefix isn't read as a provider.
    expect(redirectSettingsTarget("integrations.github.poll-prs")).toBe("integrations.github.poll-prs");
    expect(redirectSettingsTarget("integrations.codexes")).toBe("source-control");
  });

  it("reads targets from when the server's sections were in Integrations", () => {
    expect(parseSettingsTarget("integrations.fleet")).toEqual({ page: "cortex", anchor: "server.fleet" });
    expect(redirectSettingsTarget("integrations.fleet.list")).toBe("server.fleet");
    expect(redirectSettingsTarget("server.fleet.list")).toBe("server.fleet");
    expect(redirectSettingsTarget("server.fleet.always-on")).toBe("server.moves");
    // A machine's own address isn't moved: the Cortex page opens with it picked.
    expect(parseSettingsTarget("server.fleet.machine.m2")).toEqual({
      page: "cortex",
      anchor: "server.fleet.machine.m2",
    });
    expect(redirectSettingsTarget("integrations.devices.add")).toBe("server.devices.add");
    expect(redirectSettingsTarget("integrations.boards.files")).toBe("server.boards.files");
    expect(redirectSettingsTarget("integrations.boards.import")).toBe("server.boards.files");
    expect(redirectSettingsTarget("integrations.server.move")).toBe("server.moves.move");
    expect(redirectSettingsTarget("integrations.github.app")).toBe("integrations.github.app");
  });

  it("sends the rows of board files and of the old boards to where those are now", () => {
    expect(parseSettingsTarget("server.boards.old-bring")).toEqual({ page: "boards", anchor: "server.boards.old" });
    expect(redirectSettingsTarget("server.boards.old-brought")).toBe("server.boards.old");
    expect(redirectSettingsTarget("server.boards.import")).toBe("server.boards.files");
    expect(redirectSettingsTarget("server.boards.export")).toBe("server.boards.list");
    for (const id of ["old", "files", "list", "new"])
      expect(redirectSettingsTarget(`server.boards.${id}`)).toBe(`server.boards.${id}`);
  });

  it("sends the model settings that moved to where they are now", () => {
    expect(redirectSettingsTarget("models.tiers.custom")).toBe("agents.models.custom.list");
    expect(redirectSettingsTarget("models.tiers")).toBe("agents.models.tiers.list");
    expect(redirectSettingsTarget("models.tiers.custom.codex61")).toBe("agents.models.custom.codex61");
    expect(redirectSettingsTarget("tasks.review.model")).toBe("agents.operations.reviewer");
    expect(redirectSettingsTarget("tasks.new-tasks.import-model")).toBe("agents.operations.issueImport");
    expect(parseSettingsTarget("project.review-skill.model")).toEqual({
      page: "projects",
      anchor: "project.overrides.reviewer",
    });
    expect(redirectSettingsTarget("tasks.review.rounds")).toBe("tasks.review.rounds");
  });

  it("opens a model on the page of what it is for", () => {
    const page = (target: string) => parseSettingsTarget(target)?.page;
    expect(page("agents.operations.reviewer")).toBe("tasks");
    expect(page("agents.operations.boardReviewer")).toBe("tasks");
    expect(page("agents.operations.issueImport")).toBe("source-control");
    expect(page("agents.operations.prReview")).toBe("automations");
    expect(automationOfTarget("agents.operations.prReview")).toBe("review_prs");
    expect(automationOfTarget(redirectSettingsTarget("models.operations.taskRun"))).toBe("start_planned");
  });

  it("sends the list of operations and the models that have no setting any more somewhere sensible", () => {
    for (const old of ["agents.operations", "models.operations", "models.operations.ask", "agents.operations.launch"])
      expect(parseSettingsTarget(old)).toEqual({ page: "models", anchor: "agents.models" });
    expect(redirectSettingsTarget("agents.operations.review")).toBe("tasks.review");
    expect(redirectSettingsTarget("agents.operations.sail")).toBe("sail.automations");
    expect(redirectSettingsTarget("models.operations.customDetached")).toBe("sail.automations");
  });

  it("sends the sections Tasks and Source control had to what took their place", () => {
    expect(redirectSettingsTarget("tasks.planning")).toBe("tasks.planning.skill");
    expect(redirectSettingsTarget("tasks.planning.skill")).toBe("tasks.planning.skill");
    expect(redirectSettingsTarget("integrations.tickets.status")).toBe("integrations.tickets");
    expect(redirectSettingsTarget("integrations.tickets.system-jira")).toBe("integrations.tickets.system-jira");
  });

  it("sends the switches that are gone from General to their section, and a kind of notification to its group", () => {
    for (const id of ["priority-lane", "side-nav", "sail-countdown"])
      expect(redirectSettingsTarget(`board.appearance.${id}`)).toBe("board.view");
    expect(redirectSettingsTarget("board.desktop.board")).toBe("board.desktop");
    expect(redirectSettingsTarget("board.notifications.kind-pr_ready")).toBe("board.notifications.group-pull_requests");
    expect(redirectSettingsTarget("board.notifications.kind-task_quiet")).toBe("board.notifications.group-quiet");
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
      page: "projects",
      anchor: "project.overrides.plan-skill",
    });
    // Without a project they are the board's rows, and other rows stay where they are.
    expect(redirectSettingsTarget("tasks.planning.skill")).toBe("tasks.planning.skill");
    expect(redirectSettingsTarget("tasks.review.rounds", "p1")).toBe("tasks.review.rounds");
  });

  it("rejects a target nothing knows", () => {
    expect(parseSettingsTarget("nope.thing")).toBeNull();
    // Targets from before the rename aren't read (ADR 0024).
    expect(parseSettingsTarget("autopilot.automations")).toBeNull();
    expect(isSettingsPage("nope")).toBe(false);
    expect(isSettingsPage("project")).toBe(false);
    expect(isSettingsPage("projects")).toBe(true);
  });
});

describe("sectionOf", () => {
  it("maps a section or a row inside it to the section", () => {
    expect(sectionOf("sail.automations")?.label).toBe("Automations");
    expect(sectionOf("sail.limits.timeout")?.id).toBe("sail.limits");
    expect(sectionOf("agents.providers.claude-code.cli-path")?.id).toBe("agents.providers");
  });

  it("maps a row that kept its old id to the section showing it now", () => {
    expect(sectionOf("board.data.trash-retention")?.id).toBe("board.data.recently-deleted");
    expect(sectionOf("tasks.new-tasks.import-enabled")?.id).toBe("tasks.new-tasks.issue-import");
  });

  it("doesn't match a section whose id is only a prefix of another word", () => {
    expect(sectionOf("tasks.reviewer")).toBeNull();
    expect(sectionOf("unknown")).toBeNull();
  });
});

describe("what a target selects", () => {
  it("reads the provider a target is about", () => {
    expect(providerOfTarget("agents.providers.codex.cli-path")).toBe("codex");
    expect(providerOfTarget("agents.providers.machine-devbox.codex.cli-path")).toBe("codex");
    expect(providerOfTarget("agents.providers.machine-devbox")).toBeNull();
    expect(providerOfTarget("agents.providers.copilot-cli")).toBe("copilot-cli");
    expect(providerOfTarget("agents.providers")).toBeNull();
    expect(providerOfTarget("agents.providers.gemini")).toBeNull();
    expect(providerOfTarget("agents.models.codex")).toBeNull();
    expect(providerOfTarget("tasks.codex")).toBeNull();
    expect(providerOfTarget(null)).toBeNull();
  });

  it("tells the item with its switch, which a phone shows in the list, from the rows of its detail", () => {
    expect(isProviderItem("agents.providers.codex")).toBe(true);
    expect(isProviderItem("agents.providers.codex.cli-path")).toBe(false);
    expect(isProviderItem("agents.providers.t3-code.connection")).toBe(false);
    expect(isProviderItem("agents.providers")).toBe(false);
  });

  it("tells the rows of a machine from what is the same on every one", () => {
    expect(isProviderMachineRow("agents.providers.codex.cli-path")).toBe(true);
    expect(isProviderMachineRow("agents.providers.machine-devbox.codex.cli-path")).toBe(true);
    expect(isProviderMachineRow("agents.providers.t3-code.connection")).toBe(true);
    expect(isProviderMachineRow("agents.providers.claude-code.mcp")).toBe(true);
    // One machine's row of a provider's board access, which its status links to.
    const row = boardAccessRowId("codex", "9f0c");
    expect([isProviderMachineRow(row), providerOfTarget(row)]).toEqual([true, "codex"]);
    expect(isProviderMachineRow("agents.providers.codex")).toBe(false);
    expect(isProviderMachineRow("agents.providers.codex.handoff-menus")).toBe(false);
    expect(isProviderMachineRow("integrations.github.connection")).toBe(false);
  });

  it("reads the automation a target picks, but not the page's own rows", () => {
    expect(automationOfTarget("sail.automations.review_prs")).toBe("review_prs");
    expect(automationOfTarget("sail.automations.custom:abc")).toBe("custom:abc");
    expect(automationOfTarget("sail.automations.pause-sail")).toBeNull();
    expect(automationOfTarget("sail.automations")).toBeNull();
    expect(automationOfTarget("sail.limits.runner")).toBeNull();
  });

  it("knows a target in the run history", () => {
    expect(isRunsTarget("sail.runs")).toBe(true);
    expect(isRunsTarget("sail.runs.delete")).toBe(true);
    expect(isRunsTarget("sail.runsx")).toBe(false);
    expect(isRunsTarget(null)).toBe(false);
  });
});

describe("settingsRedirect", () => {
  it("leaves an address that is right alone, with a hash nothing knows too", () => {
    expect(settingsRedirect("tasks", "")).toBeNull();
    expect(settingsRedirect("tasks", "tasks.review")).toBeNull();
    expect(settingsRedirect("tasks", "whatever")).toBeNull();
  });

  it("sends an old address to its page, going by the hash first", () => {
    expect(settingsRedirect("board", "board.desktop")).toEqual({
      page: "general",
      anchor: "board.desktop",
      runs: false,
    });
    expect(settingsRedirect("sail", "")).toMatchObject({ page: "automations", runs: false });
    expect(settingsRedirect("nothing", "")).toEqual({ page: FIRST_SETTINGS_PAGE, anchor: null, runs: false });
  });

  it("opens the run history for its bookmarks, which the Automations page doesn't show", () => {
    const runs = { page: "automations", anchor: "sail.runs", runs: true };
    expect(settingsRedirect("sail", "sail.runs")).toEqual(runs);
    expect(settingsRedirect("sail", "sail.runs", "p1")).toEqual(runs);
    expect(settingsRedirect("automations", "sail.runs")).toEqual(runs);
    expect(settingsRedirect("sail.runs", "")).toEqual(runs);
  });
});

describe("pages by setup", () => {
  const all = { signsIn: true, hasProvider: true, hasSuggestions: false, manages: true };
  const shown = (setup: Parameters<typeof isPageShown>[1]) => SETTINGS_PAGE_IDS.filter((id) => isPageShown(id, setup));

  it("shows all sixteen where people sign in and a provider is on", () => {
    expect(shown(all)).toHaveLength(16);
    expect(SETTINGS_PAGE_IDS.map((id) => pageInstead(id, all)).filter(Boolean)).toEqual([]);
  });

  it("hides Sign-in & devices where nobody signs in, and opens Cortex for it", () => {
    const setup = { ...all, signsIn: false };
    expect(shown(setup)).toEqual(SETTINGS_PAGE_IDS.filter((id) => id !== "devices"));
    expect(pageInstead("devices", setup)).toBe("cortex");
  });

  it("leaves a device that can't manage Cortex one Server page, which has only the button that asks", () => {
    const setup = { ...all, manages: false };
    const server = ["devices", "boards", "backups"] as const;
    expect(shown(setup)).toEqual(SETTINGS_PAGE_IDS.filter((id) => !(server as readonly string[]).includes(id)));
    for (const id of server) expect(pageInstead(id, setup)).toBe("cortex");
    expect(isTargetShown("cortex", true, setup)).toBe(true);
    expect(isTargetShown("cortex", false, setup)).toBe(false);
    // Sail can still be read there.
    expect(isTargetShown("automations", false, setup)).toBe(true);
    expect(isTargetShown("cortex", false, all)).toBe(true);
    expect(isTargetShown("cortex", false, { ...all, manages: undefined })).toBe(false);
  });

  it("has Sign-in & devices with local sign-in too once other computers reach the server, as they need a credential", () => {
    expect(needsCredentials({ signIn: "local", network: false })).toBe(false);
    expect(needsCredentials({ signIn: "local", network: true })).toBe(true);
    expect(needsCredentials({ signIn: "passkey", network: false })).toBe(true);
    // An older server doesn't say.
    expect(needsCredentials({ signIn: null, network: false })).toBe(true);
  });

  it("hides Models and Skills until a provider is on, and opens Providers for them", () => {
    const setup = { ...all, hasProvider: false };
    expect(shown(setup)).toEqual(SETTINGS_PAGE_IDS.filter((id) => id !== "models" && id !== "skills"));
    expect(pageInstead("models", setup)).toBe("providers");
    expect(pageInstead("skills", setup)).toBe("providers");
    // A machine starts the custom hand-offs, with no provider on this board.
    expect(isPageShown("handoffs", setup)).toBe(true);
  });

  it("keeps Skills with no provider while there are suggestions, which are answered there alone", () => {
    const setup = { ...all, hasProvider: false, hasSuggestions: true };
    expect(shown(setup)).toEqual(SETTINGS_PAGE_IDS.filter((id) => id !== "models"));
    expect(pageInstead("skills", setup)).toBeNull();
    // Not known yet: neither listed nor left.
    const reading = { ...setup, hasSuggestions: undefined };
    expect(isPageShown("skills", reading)).toBe(false);
    expect(pageInstead("skills", reading)).toBeNull();
  });

  it("lists no such page, and sends nobody away from one, while the setup is unknown", () => {
    const setup = { signsIn: undefined, hasProvider: undefined, hasSuggestions: undefined, manages: undefined };
    expect(shown(setup)).toHaveLength(11);
    for (const id of ["devices", "boards", "backups", "models", "skills"] as const)
      expect(pageInstead(id, setup)).toBeNull();
  });

  it("waits with the pages only a device that can manage Cortex has, and no others", () => {
    expect(SETTINGS_PAGE_IDS.filter(isManagersPage).toSorted()).toEqual(["backups", "boards", "devices"]);
  });

  it("never opens a page that can be missing itself", () => {
    const none = { signsIn: false, hasProvider: false, hasSuggestions: false, manages: false };
    const opened = SETTINGS_PAGE_IDS.map((id) => pageInstead(id, none)).filter((id) => id !== null);
    expect(opened).toEqual(["providers", "providers", "cortex", "cortex", "cortex"]);
    expect(opened.every((id) => isPageShown(id, none))).toBe(true);
  });
});

describe("settings paths", () => {
  it("reads the page a path is on", () => {
    expect(pageOfPath("/settings/tasks")).toBe("tasks");
    expect(pageOfPath("/settings/automations/runs/all")).toBe("automations");
    expect(pageOfPath("/settings/board")).toBeNull();
    expect(pageOfPath("/settings")).toBeNull();
  });

  it("moves the old Sail and Projects sub-pages, keeping what they point at", () => {
    expect(movedSettingsPath("sail/limits")).toBe("agent-controls");
    expect(movedSettingsPath("sail/runs/all")).toBe("automations/runs/all");
    expect(movedSettingsPath("sail/custom/c1/review")).toBe("automations/custom/c1/review");
    expect(movedSettingsPath("project/recurring/r1")).toBe("automations/recurring/r1");
    // The router's catch-all for them takes the page's own address too.
    expect(movedSettingsPath("project/")).toBe("projects");
    expect(movedSettingsPath("sail/")).toBe("automations");
  });

  it("returns each editor to where what it edits is listed", () => {
    // The page itself: its list's own anchor is past the tabs.
    expect(editorListSection("/settings/automations/custom/new")).toBe("automations");
    expect(editorListSection("/settings/automations/recurring/r1")).toBe("sail.automations.recurring");
    expect(sectionOf("sail.automations.recurring")?.id).toBe("sail.automations");
    expect(editorListSection("/settings/appearance/card")).toBe("board.appearance.card");
    expect(sectionOf("board.appearance.card")?.id).toBe("board.appearance");
  });

  it("counts the run history as a page, not an editor", () => {
    expect(isEditorPath("/settings/automations")).toBe(false);
    expect(isEditorPath("/settings/automations/runs/all")).toBe(false);
    expect(isEditorPath("/settings/automations/custom/new")).toBe(true);
    expect(isEditorPath("/settings/automations/recurring/new")).toBe(true);
  });

  it("names the heading, the page and the editor in the top bar", () => {
    expect(settingsCrumbs("agent-controls", null)).toEqual(["Sail", "Agent controls"]);
    expect(settingsCrumbs("automations", "New automation")).toEqual(["Sail", "Automations", "New automation"]);
  });
});

describe("settingsPaletteEntries", () => {
  const entries = settingsPaletteEntries();

  it("has an entry per page, marked, in the sidebar's order", () => {
    expect(entries.filter((e) => e.isPage).map((e) => e.title)).toEqual(
      SETTINGS_PAGES.map((page) => `Settings: ${page.label}`),
    );
  });

  it("has an entry per section that isn't its page by another name", () => {
    const review = entries.find((e) => e.target === "tasks.review");
    expect(review).toMatchObject({ title: "Settings: Planning and review", page: "tasks", isPage: false });
    expect(review?.searchTerms).toContain("Tasks");
    expect(entries.map((e) => e.target)).toEqual(
      expect.arrayContaining(["board.time-zone", "project.checks", "server.moves"]),
    );
    const titles = entries.map((e) => e.title);
    expect(titles.filter((title, i) => titles.indexOf(title) !== i)).toEqual([]);
    // The page found by what its one section is about.
    expect(entries.find((e) => e.target === "devices")?.searchTerms).toContain("sign out");
  });
});
