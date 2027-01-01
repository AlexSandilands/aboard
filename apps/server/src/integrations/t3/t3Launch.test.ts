import {
  EMPTY_MODEL_TIERS,
  type ModelProfile,
  type ModelTier,
  type ModelTiers,
  resolveTaskModel,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import type { ShellSnapshot } from "./t3.ts";
import { autoLaunchSettings, buildLaunchOptions, WireServerConfig, type WireRefs } from "./t3Launch.ts";

const t3Project: ShellSnapshot["projects"][number] = {
  id: "t3-p1",
  title: "Acme",
  workspaceRoot: "C:\\Code\\acme",
  defaultModelSelection: null,
};

const config = (settings: Record<string, unknown> = {}, providers?: unknown[]) =>
  WireServerConfig.parse({
    providers: providers ?? [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        status: "error",
        models: [{ slug: "gpt", name: "GPT", isDefault: true }],
      },
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        enabled: true,
        status: "ready",
        supportedRuntimeModes: ["approval-required", "full-access", "bogus"],
        models: [
          { slug: "custom", name: "Custom", isCustom: true },
          { slug: "opus", name: "Opus", isDefault: true, badge: "new" },
          {
            slug: "sonnet",
            name: "Sonnet",
            isLegacy: true,
            capabilities: {
              optionDescriptors: [
                {
                  type: "select",
                  id: "effort",
                  label: "Effort",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium", isDefault: true },
                  ],
                },
                { type: "boolean", id: "fastMode", label: "Fast mode" },
                { type: "slider", id: "future" },
              ],
            },
          },
        ],
      },
      { instanceId: "off", driver: "codex", enabled: false, status: "ready", models: [] },
    ],
    settings,
  });

const shell = (threads: unknown[] = []): ShellSnapshot =>
  ({ projects: [t3Project], threads, archivedThreads: [] }) as unknown as ShellSnapshot;

const noSuggestion = { model: null, reason: null };
/** The task's model as the board resolves it: its labels, then its tier. */
const taskModel = (
  tier: ModelTier | null,
  modelTiers: ModelTiers,
  { labels = [], profiles = [] }: { labels?: string[]; profiles?: ModelProfile[] } = {},
) =>
  resolveTaskModel(
    { labels, suggestedModel: tier ? { tier, reason: null } : null },
    { modelTiers, modelProfiles: profiles },
  );

const repo: WireRefs = { isRepo: true, refs: [{ name: "main", current: true, isDefault: true, worktreePath: null }] };

describe("buildLaunchOptions defaults", () => {
  const defaults = (settings: Record<string, unknown>, project = t3Project) =>
    buildLaunchOptions({ config: config(settings), refs: repo, shell: shell(), t3Project: project, ...noSuggestion })
      .defaults;

  it("resolves runtime and workspace modes, project overrides first", () => {
    expect(defaults({})).toMatchObject({ runtimeMode: "full-access", envMode: "local", startFromOrigin: true });
    expect(
      defaults({
        defaultRuntimeMode: "auto",
        defaultThreadEnvMode: "worktree",
        newWorktreesStartFromOrigin: false,
        projectSettingsOverrides: { "t3-p1": { defaultRuntimeMode: "approval-required" } },
      }),
    ).toMatchObject({ runtimeMode: "approval-required", envMode: "worktree", startFromOrigin: false });
  });
});

describe("autoLaunchSettings", () => {
  const sonnet = { selection: { instanceId: "claudeAgent", model: "sonnet", options: [] }, label: "Sonnet" };
  const options = (opts: { settings?: Record<string, unknown>; refs?: WireRefs | null; suggest?: boolean } = {}) =>
    buildLaunchOptions({
      config: config(opts.settings ?? {}),
      refs: opts.refs === undefined ? repo : opts.refs,
      shell: shell(),
      t3Project,
      model: taskModel(opts.suggest ? "light" : null, {
        ...EMPTY_MODEL_TIERS,
        light: { description: null, t3: sonnet },
      }),
      reason: null,
    });

  it("plans on T3's default model, and never takes more access than T3's default", () => {
    // The provider offers approval-required and full-access; T3's default, auto, sits between them.
    const result = autoLaunchSettings(options({ suggest: true, settings: { defaultRuntimeMode: "auto" } }), {
      work: false,
    });
    expect(result).toMatchObject({
      ok: true,
      launch: { modelSelection: { model: "opus" }, runtimeMode: "approval-required" },
    });
  });

  it("works in a new worktree from the default branch, and in the project's folder only when that isn't a repository", () => {
    expect(autoLaunchSettings(options(), { work: true })).toMatchObject({
      launch: { workspace: { mode: "new_worktree", baseRef: "main", startFromOrigin: true } },
    });
    const noRepo = options({ refs: { isRepo: false, refs: [] } });
    expect(autoLaunchSettings(noRepo, { work: true })).toMatchObject({ launch: { workspace: { mode: "current" } } });
    expect(autoLaunchSettings(noRepo, { work: true, baseRef: "main" })).toMatchObject({ ok: false });
  });

  it("lowers the access to an automation's ceiling but never raises it past T3's default", () => {
    const mode = (settings: Record<string, unknown>, maxRuntimeMode: "approval-required" | "full-access") => {
      const result = autoLaunchSettings(options({ settings }), { work: true, maxRuntimeMode });
      return result.ok ? result.launch.runtimeMode : result.reason;
    };
    expect(mode({ defaultRuntimeMode: "full-access" }, "approval-required")).toBe("approval-required");
    expect(mode({ defaultRuntimeMode: "approval-required" }, "full-access")).toBe("approval-required");
    expect(mode({ defaultRuntimeMode: "full-access" }, "full-access")).toBe("full-access");
  });
});
