import { clampRuntimeMode, runtimeModesFor, type T3LaunchOptions, type T3LaunchProvider } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { initialPicks, keepsCommandId, refDisabledReason, refLabel, toLaunchWorkspace } from "./handoff.logic";

const effort = {
  type: "select" as const,
  id: "effort",
  label: "Effort",
  options: [
    { id: "low", label: "Low", isDefault: false },
    { id: "medium", label: "Medium", isDefault: true },
  ],
  currentValue: null,
};
const fastMode = { type: "boolean" as const, id: "fastMode", label: "Fast mode", currentValue: false };

const claude: T3LaunchProvider = {
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  displayName: "Claude",
  ready: true,
  message: null,
  supportedRuntimeModes: [],
  models: [
    { slug: "opus", name: "Claude Opus", badge: null, isLegacy: false, isDefault: true, options: [effort, fastMode] },
    { slug: "haiku", name: "Claude Haiku", badge: "new", isLegacy: false, isDefault: false, options: [] },
    { slug: "old", name: "Claude Old", badge: null, isLegacy: true, isDefault: false, options: [effort] },
  ],
};
const codex: T3LaunchProvider = {
  ...claude,
  instanceId: "codex",
  driver: "codex",
  displayName: "Codex",
  supportedRuntimeModes: ["approval-required", "auto"],
  models: [{ slug: "gpt", name: "GPT", badge: null, isLegacy: false, isDefault: true, options: [] }],
};

const ROOT = "C:\\Code\\acme";
const options: T3LaunchOptions = {
  t3ProjectId: "t3-p1",
  workspaceRoot: ROOT,
  providers: [claude, codex],
  favorites: [{ instanceId: "codex", model: "gpt" }],
  isRepo: true,
  refs: [
    { name: "main", isRemote: false, current: true, isDefault: true, worktreePath: "C:/Code/acme/" },
    { name: "feature", isRemote: false, current: false, isDefault: false, worktreePath: null },
    { name: "t3/wt", isRemote: false, current: false, isDefault: false, worktreePath: "C:/wt/one" },
    { name: "origin/main", isRemote: true, current: false, isDefault: false, worktreePath: null },
  ],
  previousWorktree: { worktreePath: "C:/wt/prev", branch: "t3/prev" },
  suggestion: null,
  defaults: {
    modelSelection: { instanceId: "claudeAgent", model: "opus", options: [] },
    runtimeMode: "full-access",
    envMode: "local",
    startFromOrigin: true,
  },
};

it("reuses a launch's commandId unless T3 definitely rejected it", () => {
  expect(keepsCommandId({ t3: "unreachable" })).toBe(true);
  expect(keepsCommandId({ t3: "protocol-after-send" })).toBe(true);
  expect(keepsCommandId(undefined)).toBe(true);
  expect(keepsCommandId(null)).toBe(true);
  expect(keepsCommandId({ t3: "failed" })).toBe(false);
  expect(keepsCommandId({ t3: "forbidden" })).toBe(false);
  expect(keepsCommandId({})).toBe(false);
});

describe("access", () => {
  it("filters runtime modes by provider support and clamps to the most permissive one", () => {
    expect(runtimeModesFor(claude)).toHaveLength(4);
    expect(runtimeModesFor(codex).map((m) => m.label)).toEqual(["Supervised", "Auto"]);
    expect(clampRuntimeMode("full-access", codex)).toBe("auto");
    expect(clampRuntimeMode("approval-required", codex)).toBe("approval-required");
  });
});

describe("initial picks", () => {
  it("never starts a fix in the checkout, even when T3 has no ref for the branch", () => {
    expect(initialPicks(options, { fixBranch: "feat/x" }, false).choice).toEqual({ mode: "new_worktree", ref: null });
    expect(initialPicks({ ...options, isRepo: false }, { fixBranch: "feat/x" }, false).choice.mode).toBe("current");
  });

  it("starts a task's worktree from its target branch", () => {
    const withBranch = {
      ...options,
      refs: [...options.refs, { ...options.refs[1]!, name: "epic/1", isDefault: false }],
    };
    expect(initialPicks(withBranch, { baseBranch: "epic/1" }, false).choice).toEqual({
      mode: "new_worktree",
      ref: "epic/1",
    });
  });

  it("starts it from origin when T3's list doesn't have the target branch", () => {
    const { choice } = initialPicks(options, { baseBranch: "release/4" }, false);
    expect(choice).toEqual({ mode: "new_worktree", ref: "origin/release/4" });
    expect(toLaunchWorkspace(options, choice)).toEqual({
      mode: "new_worktree",
      baseRef: "release/4",
      startFromOrigin: true,
    });
    expect(refLabel(options, choice)).toBe("From origin/release/4");
  });
});

describe("workspace", () => {
  it("never switches the current checkout's branch", () => {
    expect(refDisabledReason(options.refs[1]!, "current", ROOT)).toMatch(/New worktree/);
    expect(refDisabledReason(options.refs[1]!, "new_worktree", ROOT)).toBeNull();
    expect(refDisabledReason(options.refs[2]!, "current", ROOT)).toBeNull();
    expect(toLaunchWorkspace(options, { mode: "current", ref: "feature" })).toBeNull();
  });
});
