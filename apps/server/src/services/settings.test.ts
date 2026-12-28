import { hostname } from "node:os";
import { machineNameFrom, resolveOperationModel } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser } from "../test/signIn.ts";

/** Settings decide what an approved task runs, so only the owner's signed-in browser changes them. */
const ownerPatch = (h: ReturnType<typeof createTestHarness>) => {
  const browser = signInBrowser(h);
  return async (json: unknown) => (await browser).request("/api/settings", { method: "PATCH", json });
};

describe("custom models", () => {
  it("keeps the stored models that still parse when one doesn't, and the first of a repeated id", () => {
    const h = createTestHarness();
    const ok = { id: "fast", name: "Fast", labels: ["quick"], description: null, t3: null };
    createRepos(h.db).settings.set("modelProfiles", [ok, { id: "deep", name: "Bad" }, { ...ok, name: "Again" }, 7]);
    expect(h.services.settings.get().modelProfiles).toEqual([ok]);
    createRepos(h.db).settings.set("modelProfiles", "not a list");
    expect(h.services.settings.get().modelProfiles).toEqual([]);
  });
});

describe("custom hand-offs", () => {
  const handoff = {
    id: "sandbox",
    name: "Sandbox check",
    prompt: "{{task}}\n\nRun the sandbox.",
    target: "t3-code" as const,
    skipDialog: true,
    model: "inherit" as const,
    workspace: "task_worktree" as const,
    projectIds: null,
  };

  it("has none by default, and replaces the whole list on a save", () => {
    const h = createTestHarness();
    expect(h.services.settings.get().customHandoffs).toEqual([]);
    const docs = {
      ...handoff,
      id: "docs",
      name: "Write the docs",
      target: "codex" as const,
      model: { tier: "deep" as const },
    };
    expect(h.services.settings.update({ customHandoffs: [handoff, docs] }).customHandoffs).toEqual([handoff, docs]);
    expect(h.services.settings.update({ customHandoffs: [docs] }).customHandoffs).toEqual([docs]);
    // Another setting leaves them alone.
    expect(h.services.settings.update({ githubPolling: false }).customHandoffs).toEqual([docs]);
  });

  it("stores an empty project list as every project", () => {
    const h = createTestHarness();
    const saved = h.services.settings.update({
      customHandoffs: [
        { ...handoff, projectIds: [] },
        { ...handoff, id: "two", projectIds: ["p1", "p1"] },
      ],
    });
    expect(saved.customHandoffs.map((x) => x.projectIds)).toEqual([null, ["p1"]]);
  });

  it("keeps the stored hand-offs that still parse when one doesn't", () => {
    const h = createTestHarness();
    createRepos(h.db).settings.set("customHandoffs", [handoff, { id: "bad" }, { ...handoff, name: "Again" }, 7]);
    expect(h.services.settings.get().customHandoffs).toEqual([handoff]);
    createRepos(h.db).settings.set("customHandoffs", "not a list");
    expect(h.services.settings.get().customHandoffs).toEqual([]);
  });
});

describe("CLI efforts", () => {
  const saved = (h: ReturnType<typeof createTestHarness>) => h.services.settings.get();

  it("saves a tier's and a custom model's effort with its model, and reads it back", () => {
    const h = createTestHarness();
    h.services.settings.update({
      modelTiers: {
        deep: { description: null, t3: null, cli: { "claude-code": "opus" }, cliEffort: { "claude-code": "max" } },
      },
      modelProfiles: [
        {
          id: "fast",
          name: "Fast",
          labels: [],
          description: null,
          t3: null,
          cli: { "copilot-cli": "gpt-5.4" },
          cliEffort: { "copilot-cli": "none" },
        },
      ],
    });
    expect(saved(h).modelTiers.deep.cliEffort).toEqual({ "claude-code": "max" });
    expect(saved(h).modelProfiles[0]?.cliEffort).toEqual({ "copilot-cli": "none" });
  });

  it("drops an effort once its model is cleared", () => {
    const h = createTestHarness();
    const deep = { description: null, t3: null };
    h.services.settings.update({
      modelTiers: { deep: { ...deep, cli: { "claude-code": "opus" }, cliEffort: { "claude-code": "max" } } },
    });
    h.services.settings.update({
      modelTiers: { deep: { ...deep, cli: { "claude-code": null }, cliEffort: { "claude-code": "max" } } },
    });
    expect(saved(h).modelTiers.deep).not.toHaveProperty("cliEffort");
  });

  it("refuses an effort the harness's CLI doesn't take", () => {
    const h = createTestHarness();
    const update = () =>
      h.services.settings.update({
        modelTiers: {
          light: {
            description: null,
            t3: null,
            cli: { "claude-code": "haiku" },
            cliEffort: { "claude-code": "minimal" },
          },
        },
      });
    expect(update).toThrow(/Claude Code has no effort minimal/);
  });
});

describe("operation models", () => {
  it("starts with none set, so every operation takes its default", () => {
    const { services } = createTestHarness();
    expect(services.settings.get().operationModels).toEqual({});
    expect(services.settings.get()).not.toHaveProperty("reviewModel");
    expect(services.settings.get()).not.toHaveProperty("issueImportModel");
  });

  it("reads stored choices one by one, dropping one that is no ModelChoice or has no setting any more", () => {
    const h = createTestHarness();
    createRepos(h.db).settings.set("operationModels", {
      issueImport: { provider: "claude-code", model: "claude-sonnet-5-5" },
      improve: { tier: "huge" },
      ask: { tier: "deep" },
      retired: { model: "haiku" },
    });
    expect(h.services.settings.get().operationModels).toEqual({
      issueImport: { provider: "claude-code", model: "claude-sonnet-5-5" },
    });
  });

  it("merges each change, and null puts an operation back to its default", async () => {
    const h = createTestHarness();
    const patch = ownerPatch(h);
    await patch({
      operationModels: { issueImport: { tier: "light" }, reviewer: { provider: "codex", model: "gpt-5.5" } },
    });
    await patch({ operationModels: { improve: "inherit" } });
    expect(h.services.settings.get().operationModels).toEqual({
      issueImport: { tier: "light" },
      reviewer: { provider: "codex", model: "gpt-5.5" },
      improve: "inherit",
    });
    await patch({ operationModels: { reviewer: null } });
    expect(h.services.settings.get().operationModels).toEqual({ issueImport: { tier: "light" }, improve: "inherit" });
  });

  it("refuses a model that couldn't go on a command line, an unknown operation, a tier or provider that doesn't exist", async () => {
    const h = createTestHarness();
    const patch = ownerPatch(h);
    expect(
      (await patch({ operationModels: { improve: { provider: "claude-code", model: "haiku; rm -rf /" } } })).status,
    ).toBe(400);
    expect((await patch({ operationModels: { improve: { tier: "huge" } } })).status).toBe(400);
    expect((await patch({ operationModels: { improve: { provider: "t3-code", model: "x" } } })).status).toBe(400);
    expect((await patch({ operationModels: { nope: { tier: "light" } } })).status).toBe(400);
    expect((await patch({ operationModels: { ask: { tier: "light" } } })).status).toBe(400);
    // A bare model, as older clients sent, names no provider.
    expect((await patch({ operationModels: { issueImport: "haiku" } })).status).toBe(400);
  });
});

describe("hidden hand-off targets", () => {
  it("shows every target by default, and merges each switch so one doesn't undo another", async () => {
    const h = createTestHarness();
    expect(h.services.settings.get().handoffMenus).toEqual({
      "t3-code": true,
      "claude-code": true,
      codex: true,
      "copilot-cli": true,
      antigravity: true,
    });
    const patch = ownerPatch(h);
    await patch({ handoffMenus: { "copilot-cli": false } });
    await patch({ handoffMenus: { "t3-code": false } });
    await patch({ handoffMenus: { codex: false } });
    expect(h.services.settings.get().handoffMenus).toEqual({
      "t3-code": false,
      "claude-code": true,
      codex: false,
      "copilot-cli": false,
      antigravity: true,
    });
    expect((await patch({ handoffMenus: { cursor: false } })).status).toBe(400);
  });
});

describe("providers", () => {
  it("starts with none added, and saves the list with blank CLI paths as none", async () => {
    const h = createTestHarness();
    expect(h.services.settings.get().providers).toEqual([]);
    const patch = ownerPatch(h);
    const res = await patch({
      providers: [
        { id: "claude-code", enabled: true, cliPath: "  /opt/claude  " },
        { id: "t3-code", enabled: false, cliPath: "  " },
        { id: "codex", enabled: true },
      ],
    });
    expect(res.status).toBe(200);
    expect(h.services.settings.get().providers).toEqual([
      { id: "claude-code", enabled: true, cliPath: "/opt/claude" },
      { id: "t3-code", enabled: false, cliPath: null },
      { id: "codex", enabled: true, cliPath: null },
    ]);
  });

  it("refuses a provider it doesn't know or one listed twice", async () => {
    const h = createTestHarness();
    const patch = ownerPatch(h);
    expect((await patch({ providers: [{ id: "gemini", enabled: true }] })).status).toBe(400);
    const twice = [
      { id: "codex", enabled: true },
      { id: "codex", enabled: false },
    ];
    expect((await patch({ providers: twice })).status).toBe(400);
  });

  it("skips stored entries that no longer parse, keeping the first of a repeated id", () => {
    const h = createTestHarness();
    createRepos(h.db).settings.set("providers", [
      { id: "codex", enabled: true, cliPath: "/opt/codex" },
      { id: "gemini", enabled: true },
      { id: "codex", enabled: false },
      "junk",
    ]);
    expect(h.services.settings.get().providers).toEqual([{ id: "codex", enabled: true, cliPath: "/opt/codex" }]);
  });

  it("hides the Copilot CLI: the route refuses it, and a stored entry reads as off and runs nothing", async () => {
    const h = createTestHarness();
    const patch = ownerPatch(h);
    const refused = await patch({ providers: [{ id: "copilot-cli", enabled: true }] });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("GitHub Copilot can't be added yet");
    // Off and new here (a board pushing its list to a machine): dropped, so the rest of the list still saves.
    expect(
      (
        await patch({
          providers: [
            { id: "copilot-cli", enabled: false },
            { id: "codex", enabled: true },
          ],
        })
      ).status,
    ).toBe(200);
    expect(h.services.settings.get().providers).toEqual([{ id: "codex", enabled: true, cliPath: null }]);
    // Stored before it was hidden: kept with its CLI path, read as off.
    createRepos(h.db).settings.set("providers", [
      { id: "copilot-cli", enabled: true, cliPath: "/opt/copilot" },
      { id: "codex", enabled: true },
    ]);
    const settings = h.services.settings.get();
    expect(settings.providers).toEqual([
      { id: "copilot-cli", enabled: false, cliPath: "/opt/copilot" },
      { id: "codex", enabled: true, cliPath: null },
    ]);
    // Nothing resolves to it, typed or as a fallback.
    expect(resolveOperationModel("taskRun", {}, settings)).toMatchObject({ ok: true, provider: "codex" });
    const typed = { ...settings, operationModels: { taskRun: { provider: "copilot-cli" as const, model: "gpt-5.4" } } };
    expect(resolveOperationModel("taskRun", {}, typed)).toMatchObject({ ok: false });
    // The web sends the whole list back with it off, which is kept; switching it on is refused.
    expect((await patch({ providers: settings.providers })).status).toBe(200);
    const on = settings.providers.map((p) => ({ ...p, enabled: true }));
    expect((await patch({ providers: on })).status).toBe(400);
  });

  it("publishes the new list, so open pages follow", () => {
    const h = createTestHarness();
    h.services.settings.update({ providers: [{ id: "antigravity", enabled: true }] });
    expect(h.events).toContainEqual({
      type: "providers.changed",
      providers: [{ id: "antigravity", enabled: true, cliPath: null }],
    });
    h.events.length = 0;
    h.services.settings.update({ githubPolling: false });
    expect(h.events.some((e) => e.type === "providers.changed")).toBe(false);
  });
});

describe("machine name", () => {
  it("follows the host name until one is set, and goes back to it when cleared", () => {
    const h = createTestHarness();
    expect(h.services.settings.get()).toMatchObject({
      machineName: machineNameFrom(hostname()),
      machineNameIsDefault: true,
    });
    h.services.settings.update({ machineName: "work-laptop" });
    expect(h.services.settings.get()).toMatchObject({ machineName: "work-laptop", machineNameIsDefault: false });
    h.services.settings.update({ machineName: null });
    expect(h.services.settings.get().machineNameIsDefault).toBe(true);
  });

  it("refuses a name that can't be a folder", async () => {
    const h = createTestHarness();
    const res = await ownerPatch(h)({ machineName: "../up" });
    expect(res.status).toBe(400);
  });
});

describe("what the T3 token allows", () => {
  it("is kept beside the token and cleared when the token changes", () => {
    const h = createTestHarness();
    const settings = h.services.settings;
    expect(settings.t3Access()).toBeNull();
    settings.update({ t3Token: "first" });
    settings.setT3Access("read-only");
    // Saving the same token again changes nothing it allows.
    settings.update({ t3Token: "first" });
    expect(settings.t3Access()).toBe("read-only");
    settings.update({ t3Token: "second" });
    expect(settings.t3Access()).toBeNull();
    settings.setT3Access("operate");
    settings.update({ t3Token: null });
    expect(settings.t3Access()).toBeNull();
  });
});

describe("the setup guide's setting", () => {
  it("starts with no path and nothing said, and a partial write leaves the rest", () => {
    const h = createTestHarness();
    const none = { path: null, quiet: {}, buttonDismissed: false, opened: false };
    expect(h.services.settings.get().setupGuide).toEqual(none);
    h.services.settings.update({ setupGuide: { opened: true } });
    h.services.settings.update({ setupGuide: { path: "sail", quiet: { github: true } } });
    h.services.settings.update({ setupGuide: { quiet: { backup: true } } });
    expect(h.services.settings.get().setupGuide).toEqual({
      path: "sail",
      quiet: { github: true, backup: true },
      buttonDismissed: false,
      opened: true,
    });
    expect(h.services.settings.update({ setupGuide: { quiet: { github: false } } }).setupGuide.quiet).toEqual({
      github: false,
      backup: true,
    });
  });

  it("starts over when what is stored no longer parses", () => {
    const h = createTestHarness();
    createRepos(h.db).settings.set("setupGuide", { path: "someone", opened: true });
    expect(h.services.settings.get().setupGuide.path).toBeNull();
  });
});
