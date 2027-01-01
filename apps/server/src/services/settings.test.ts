import { resolveOperationModel } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser } from "../test/signIn.ts";

/** Settings decide what an approved task runs, so only the owner's signed-in browser changes them. */
const ownerPatch = (h: ReturnType<typeof createTestHarness>) => {
  const browser = signInBrowser(h);
  return async (json: unknown) => (await browser).request("/api/settings", { method: "PATCH", json });
};

describe("operation models", () => {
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

describe("stored lists", () => {
  it("lose only the entries that no longer parse, and repeated ids after the first", () => {
    const h = createTestHarness();
    const { settings } = createRepos(h.db);
    const provider = { id: "codex", enabled: true, cliPath: "/opt/codex" };
    settings.set("providers", [provider, { id: "gemini", enabled: true }, { id: "codex", enabled: false }, "junk"]);
    const model = { id: "fast", name: "Fast", labels: ["quick"], description: null, t3: null };
    settings.set("modelProfiles", [model, { id: "deep", name: "Bad" }, { ...model, name: "Again" }, 7]);
    const handoff = {
      id: "sandbox",
      name: "Sandbox check",
      prompt: "{{task}}",
      target: "t3-code",
      skipDialog: true,
      model: "inherit",
      workspace: "task_worktree",
      projectIds: null,
    };
    settings.set("customHandoffs", [handoff, { id: "bad" }, { ...handoff, name: "Again" }, 7]);
    expect(h.services.settings.get()).toMatchObject({
      providers: [provider],
      modelProfiles: [model],
      customHandoffs: [handoff],
    });
  });
});

describe("providers", () => {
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
});

describe("machine name", () => {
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
