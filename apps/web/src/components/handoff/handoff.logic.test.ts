import {
  clampRuntimeMode,
  DEFAULT_HANDOFF_MENUS,
  runtimeModesFor,
  type T3LaunchOptions,
  type T3LaunchProvider,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  canStartProjectT3Thread,
  canStartT3Thread,
  handoffClis,
  heldHandoffClis,
  emptyPickState,
  initialPicks,
  pickBy,
  initialWorkspaceChoice,
  keepsCommandId,
  launchModelSelection,
  modelTraits,
  optionValue,
  pickPinnedRef,
  pinnedRefRows,
  presetWorkspaceChoice,
  withTaskRefs,
  refBadge,
  refDisabledReason,
  refLabel,
  selectionAfterPlanToggle,
  selectionLabel,
  selectModel,
  setOption,
  showHandoffActions,
  followupEpicBranch,
  syncPicks,
  toLaunchWorkspace,
  workspaceLabel,
} from "./handoff.logic";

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

describe("suggested model", () => {
  const sonnet = { instanceId: "claudeAgent", model: "sonnet", options: [{ id: "effort", value: "low" }] };
  const suggested: T3LaunchOptions = {
    ...options,
    suggestion: {
      tier: "light",
      name: "Light",
      source: "tier",
      label: null,
      reason: null,
      modelSelection: sonnet,
      unavailable: null,
    },
  };

  it("starts work on the suggested model and planning on T3's default", () => {
    expect(launchModelSelection(suggested, false)).toEqual(sonnet);
    expect(launchModelSelection(suggested, true)?.model).toBe("opus");
    expect(launchModelSelection(options, false)?.model).toBe("opus");
    const unresolved = { ...options, suggestion: { ...suggested.suggestion!, modelSelection: null, unavailable: "x" } };
    expect(launchModelSelection(unresolved, false)?.model).toBe("opus");
  });

  it("swaps models when the mode toggles, keeping a model picked by hand", () => {
    expect(selectionAfterPlanToggle(suggested, sonnet, true)?.model).toBe("opus");
    expect(selectionAfterPlanToggle(suggested, options.defaults.modelSelection, false)).toEqual(sonnet);
    const picked = { instanceId: "codex", model: "gpt", options: [] };
    expect(selectionAfterPlanToggle(suggested, picked, true)).toEqual(picked);
  });
});

it("selectionLabel names the model and the options set explicitly", () => {
  expect(selectionLabel(options, { instanceId: "codex", model: "gpt", options: [] })).toBe("GPT");
  expect(selectionLabel(options, { instanceId: "codex", model: "gone", options: [] })).toBe("gone");
  const opus = {
    instanceId: "claudeAgent",
    model: "opus",
    options: [
      { id: "effort", value: "low" },
      { id: "fastMode", value: true },
    ],
  };
  expect(selectionLabel(options, opus)).toBe("Claude Opus, Low, fast");
});

describe("visibility", () => {
  const task = { status: "backlog" as const, archivedAt: null };
  const project = { t3ProjectId: null, workspaceRoot: ROOT };
  const t3 = { detected: true };
  const added = (["t3-code", "claude-code", "codex", "copilot-cli"] as const).map((id) => ({
    id,
    enabled: true,
    cliPath: null,
  }));
  const settings = { t3TokenSet: true, providers: added };

  it("shows hand-off actions on Done tasks (a follow-up), but not on archived ones", () => {
    expect(showHandoffActions(task)).toBe(true);
    expect(showHandoffActions({ ...task, status: "done" })).toBe(true);
    expect(showHandoffActions({ ...task, archivedAt: "x" })).toBe(false);
  });

  it("finds a Done task's code on its epic's branch only until the epic merges", () => {
    const done = {
      kind: "task" as const,
      status: "done" as const,
      resolution: null,
      integrationBranch: "epic/3-x",
      parent: { id: "e", number: 3, title: "X" },
    };
    const epic = (merged: boolean) => ({ id: "e", integrationMerge: { merged, by: null, pr: null } });
    expect(followupEpicBranch(done, [epic(false)])).toBe("epic/3-x");
    expect(followupEpicBranch(done, [epic(true)])).toBeNull();
    expect(followupEpicBranch(done, undefined)).toBeNull();
    expect(followupEpicBranch({ ...done, parent: null }, [epic(false)])).toBeNull();
  });

  it("offers no hand-off on a manual task, which is for a person", () => {
    expect(showHandoffActions({ ...task, manual: true })).toBe(false);
    expect(showHandoffActions({ ...task, manual: false })).toBe(true);
  });

  it("offers hand-off on epics too, whose prompt starts their tasks, finished ones included", () => {
    const epic = { ...task, kind: "epic" as const };
    expect(showHandoffActions(epic)).toBe(true);
    expect(showHandoffActions({ ...epic, status: "done" })).toBe(true);
    expect(showHandoffActions({ ...epic, archivedAt: "x" })).toBe(false);
  });

  it("offers a new T3 Code thread on a finished epic, and on a finished task for a follow-up", () => {
    expect(canStartT3Thread({ ...task, status: "done", kind: "epic" }, project, t3, settings)).toBe(true);
    expect(canStartT3Thread({ ...task, status: "done" }, project, t3, settings)).toBe(true);
  });

  it("offers a new T3 Code thread whenever T3 can take it, even with threads linked", () => {
    expect(canStartT3Thread(task, project, t3, settings)).toBe(true);
    expect(canStartT3Thread(task, project, { detected: false }, settings)).toBe(false);
    expect(canStartT3Thread(task, project, t3, { ...settings, t3TokenSet: false })).toBe(false);
    expect(canStartT3Thread(task, { t3ProjectId: null, workspaceRoot: null }, t3, settings)).toBe(false);
    expect(canStartT3Thread(task, { t3ProjectId: "t3-p1", workspaceRoot: null }, t3, settings)).toBe(true);
  });

  it("offers Suggest epics in T3 Code for a project on the same conditions, with no task involved", () => {
    expect(canStartProjectT3Thread(project, t3, settings)).toBe(true);
    expect(canStartProjectT3Thread(project, { detected: false }, settings)).toBe(false);
    expect(canStartProjectT3Thread({ t3ProjectId: null, workspaceRoot: null }, t3, settings)).toBe(false);
  });

  it("leaves out a target the user hid from the menus", () => {
    const hidden = {
      ...settings,
      handoffMenus: { "t3-code": false, "claude-code": true, codex: true, "copilot-cli": true, antigravity: true },
    };
    expect(canStartT3Thread(task, project, t3, hidden)).toBe(false);
    expect(canStartProjectT3Thread(project, t3, hidden)).toBe(false);
    const clis = [
      { harness: "claude-code" as const, available: true, path: null },
      { harness: "codex" as const, available: true, path: null },
    ];
    expect(handoffClis(clis, { ...hidden, handoffMenus: { ...hidden.handoffMenus, codex: false } })).toEqual([
      "claude-code",
    ]);
    expect(handoffClis(clis, hidden)).toEqual(["claude-code", "codex"]);
    expect(handoffClis([{ harness: "claude-code", available: false, path: null }], undefined)).toEqual([]);
  });

  it("offers Antigravity once it is added and installed", () => {
    const agy = [{ harness: "antigravity" as const, available: true, path: "/usr/bin/agy" }];
    expect(handoffClis(agy, settings)).toEqual([]);
    const withAgy = {
      ...settings,
      providers: [...settings.providers, { id: "antigravity" as const, enabled: true, cliPath: null }],
    };
    expect(handoffClis(agy, withAgy)).toEqual(["antigravity"]);
    expect(heldHandoffClis(withAgy, undefined).map((cli) => cli.harness)).toContain("antigravity");
  });

  it("offers Codex like the other CLIs, though its session links itself", () => {
    const clis = [
      { harness: "claude-code" as const, available: true, path: null },
      { harness: "codex" as const, available: true, path: null },
      { harness: "copilot-cli" as const, available: false, path: null },
    ];
    expect(handoffClis(clis, settings)).toEqual(["claude-code", "codex"]);
    expect(handoffClis(clis, { ...settings, handoffMenus: { ...DEFAULT_HANDOFF_MENUS, codex: false } })).toEqual([
      "claude-code",
    ]);
    const noCodex = { ...settings, providers: added.filter((p) => p.id !== "codex") };
    expect(handoffClis(clis, noCodex)).toEqual(["claude-code"]);
  });

  it("leaves out a provider that isn't added or is switched off, or isn't offered", () => {
    const clis = [
      { harness: "claude-code" as const, available: true, path: null },
      { harness: "copilot-cli" as const, available: true, path: null },
    ];
    const onlyClaude = { ...settings, providers: [{ id: "claude-code" as const, enabled: true, cliPath: null }] };
    expect(handoffClis(clis, onlyClaude)).toEqual(["claude-code"]);
    expect(canStartT3Thread(task, project, t3, onlyClaude)).toBe(false);
    const off = { ...settings, providers: added.map((p) => ({ ...p, enabled: p.id !== "t3-code" })) };
    expect(canStartProjectT3Thread(project, t3, off)).toBe(false);
    // The Copilot CLI isn't offered (ADR 0022): added, on and installed, it still has no menu entry.
    expect(handoffClis(clis, off)).toEqual(["claude-code"]);
  });
});

describe("model picker", () => {
  it("keeps compatible option values when switching models and defaults the rest", () => {
    const start = setOption(setOption(options.defaults.modelSelection!, "effort", "low"), "fastMode", true);
    expect(optionValue(start, effort)).toBe("low");
    const old = selectModel(start, { provider: claude, model: claude.models[2]! });
    expect(old).toEqual({ instanceId: "claudeAgent", model: "old", options: [{ id: "effort", value: "low" }] });
    const haiku = selectModel(start, { provider: claude, model: claude.models[1]! });
    expect(haiku.options).toEqual([]);
    expect(optionValue({ ...haiku, model: "opus" }, effort)).toBe("medium");
  });

  it("finds the effort select and fast mode toggle", () => {
    expect(modelTraits(claude.models[0])).toEqual({ effort, fastMode });
    expect(modelTraits(claude.models[1])).toEqual({ effort: null, fastMode: null });
  });
});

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
  const worktree = { ...options, defaults: { ...options.defaults, envMode: "worktree" as const } };

  it("takes the mode's model, T3's access default and its workspace default", () => {
    expect(initialPicks(worktree, {}, false)).toEqual({
      selection: options.defaults.modelSelection,
      runtimeMode: clampRuntimeMode(options.defaults.runtimeMode, claude),
      choice: { mode: "new_worktree", ref: null },
    });
  });

  it("starts planning in the checkout whatever T3's default", () => {
    expect(initialPicks(worktree, { checkout: true }, true).choice).toEqual({ mode: "current", ref: null });
  });

  it("never starts a fix in the checkout, even when T3 has no ref for the branch", () => {
    expect(initialPicks(options, { fixBranch: "feat/x" }, false).choice).toEqual({ mode: "new_worktree", ref: null });
    expect(initialPicks({ ...options, isRepo: false }, { fixBranch: "feat/x" }, false).choice.mode).toBe("current");
  });

  it("starts a task's worktree from its integration branch when T3 lists it", () => {
    const withBranch = {
      ...options,
      refs: [...options.refs, { ...options.refs[1]!, name: "epic/1", isDefault: false }],
    };
    expect(initialPicks(withBranch, { integrationBranch: "epic/1" }, false).choice).toEqual({
      mode: "new_worktree",
      ref: "epic/1",
    });
  });
});

describe("syncPicks", () => {
  const sonnet = { instanceId: "claudeAgent", model: "sonnet", options: [] };
  const refreshed: T3LaunchOptions = { ...options, defaults: { ...options.defaults, modelSelection: sonnet } };

  it("has nothing to pick from while the options load", () => {
    expect(syncPicks(emptyPickState, undefined, {}, false)).toBe(emptyPickState);
  });

  it("seeds when the options arrive, and is left alone when nothing changed", () => {
    const seeded = syncPicks(emptyPickState, options, {}, false);
    expect(seeded.picks?.selection).toEqual(options.defaults.modelSelection);
    expect(syncPicks(seeded, options, {}, false)).toBe(seeded);
  });

  it("follows a refresh until something is picked", () => {
    const seeded = syncPicks(emptyPickState, options, {}, false);
    expect(syncPicks(seeded, refreshed, {}, false).picks?.selection).toEqual(sonnet);
  });

  it("never moves a choice after the user has picked", () => {
    const seeded = syncPicks(emptyPickState, options, {}, false);
    const picked = pickBy(seeded, (p) => ({ ...p, runtimeMode: "approval-required" }));
    expect(picked.touched).toBe(true);
    expect(syncPicks(picked, refreshed, {}, false)).toBe(picked);
    expect(picked.picks?.runtimeMode).toBe("approval-required");
  });

  it("ignores a pick before there are pickers", () => {
    expect(pickBy(emptyPickState, (p) => p)).toBe(emptyPickState);
  });
});

describe("workspace", () => {
  it("starts in the configured mode", () => {
    expect(initialWorkspaceChoice(options)).toEqual({ mode: "current", ref: null });
    const worktree = { ...options, defaults: { ...options.defaults, envMode: "worktree" as const } };
    expect(initialWorkspaceChoice(worktree)).toEqual({ mode: "new_worktree", ref: null });
    expect(initialWorkspaceChoice({ ...worktree, isRepo: false }).mode).toBe("current");
  });

  it("badges refs like T3", () => {
    expect(options.refs.map((r) => refBadge(r, ROOT))).toEqual(["current", null, "worktree", "remote"]);
  });

  it("never switches the current checkout's branch", () => {
    expect(refDisabledReason(options.refs[1]!, "current", ROOT)).toMatch(/New worktree/);
    expect(refDisabledReason(options.refs[1]!, "new_worktree", ROOT)).toBeNull();
    expect(refDisabledReason(options.refs[2]!, "current", ROOT)).toBeNull();
    expect(toLaunchWorkspace(options, { mode: "current", ref: "feature" })).toBeNull();
  });

  it("maps choices to the launch workspace", () => {
    expect(toLaunchWorkspace(options, { mode: "current", ref: null })).toEqual({ mode: "current" });
    expect(toLaunchWorkspace(options, { mode: "current", ref: "t3/wt" })).toEqual({
      mode: "existing_worktree",
      worktreePath: "C:/wt/one",
      branch: "t3/wt",
    });
    expect(toLaunchWorkspace(options, { mode: "new_worktree", ref: null })).toEqual({
      mode: "new_worktree",
      baseRef: "main",
      startFromOrigin: true,
    });
    expect(toLaunchWorkspace(options, { mode: "new_worktree", ref: "origin/main" })).toEqual({
      mode: "new_worktree",
      baseRef: "origin/main",
      startFromOrigin: false,
    });
    expect(toLaunchWorkspace(options, { mode: "previous", ref: null })).toEqual({
      mode: "existing_worktree",
      worktreePath: "C:/wt/prev",
      branch: "t3/prev",
    });
  });

  it("labels the triggers", () => {
    expect(workspaceLabel(options, { mode: "current", ref: null })).toBe("Current checkout");
    expect(workspaceLabel(options, { mode: "current", ref: "t3/wt" })).toBe("Current worktree");
    expect(refLabel(options, { mode: "current", ref: null })).toBe("main");
    expect(refLabel(options, { mode: "new_worktree", ref: null })).toBe("From origin/main");
    expect(refLabel(options, { mode: "new_worktree", ref: "origin/main" })).toBe("From origin/main");
    expect(refLabel(options, { mode: "previous", ref: null })).toBe("t3/prev");
  });
});

describe("the task's branches in the T3 dialog", () => {
  const pr = { kind: "pr" as const, label: "PR #7 open", inactive: false };
  const session = { kind: "agent_session" as const, label: "Codex session", inactive: false };
  const withBranches: T3LaunchOptions = {
    ...options,
    taskBranches: [
      // T3 lists feature without a worktree; the board knows one.
      { name: "feature", sources: [pr], worktreePath: "C:/wt/feature", inactive: false },
      // Beyond the refs T3 listed.
      { name: "codex/far", sources: [session], worktreePath: "C:/wt/far", inactive: false },
      // Only on origin, no worktree.
      { name: "main-ish", sources: [pr], worktreePath: null, inactive: true },
    ],
    refs: [
      ...options.refs,
      { name: "origin/main-ish", isRemote: true, current: false, isDefault: false, worktreePath: null },
    ],
  };
  const merged = withTaskRefs(withBranches);

  it("puts the task's worktrees on T3's refs, and returns the same options when there are none", () => {
    expect(merged.refs.find((r) => r.name === "feature")?.worktreePath).toBe("C:/wt/feature");
    expect(merged.refs.find((r) => r.name === "codex/far")).toMatchObject({
      isRemote: false,
      worktreePath: "C:/wt/far",
    });
    expect(withTaskRefs(options)).toBe(options);
  });

  it("pins each branch with its sources; one without a worktree is disabled under Current checkout", () => {
    const rows = pinnedRefRows(merged, { mode: "current", ref: null });
    expect(rows.map((r) => [r.value, r.badge, r.disabledReason === null])).toEqual([
      ["feature", "worktree", true],
      ["codex/far", "worktree", true],
      ["origin/main-ish", "remote", false],
    ]);
    expect(rows[0]!.sources).toEqual([pr]);
    expect(pinnedRefRows(merged, { mode: "new_worktree", ref: null }).every((r) => r.disabledReason === null)).toBe(
      true,
    );
    expect(pinnedRefRows(options, { mode: "current", ref: null })).toEqual([]);
  });

  it("runs in the task's worktree when one is picked from the group, from any workspace", () => {
    const choice = pickPinnedRef(merged, { mode: "new_worktree", ref: null }, "feature");
    expect(choice).toEqual({ mode: "current", ref: "feature" });
    expect(toLaunchWorkspace(merged, choice)).toEqual({
      mode: "existing_worktree",
      worktreePath: "C:/wt/feature",
      branch: "feature",
    });
    expect(workspaceLabel(merged, choice)).toBe("Task worktree");
    // Another branch's worktree is still just the current one.
    expect(workspaceLabel(merged, { mode: "current", ref: "t3/wt" })).toBe("Current worktree");
    // Without a worktree it is a base, as any ref.
    expect(pickPinnedRef(merged, { mode: "new_worktree", ref: null }, "origin/main-ish")).toEqual({
      mode: "new_worktree",
      ref: "origin/main-ish",
    });
  });
});

describe("a custom hand-off's workspace in the T3 dialog", () => {
  const branch = (name: string, worktreePath: string | null) => ({
    name,
    sources: [{ kind: "pr" as const, label: "PR #1 open", inactive: false }],
    worktreePath,
    inactive: false,
  });
  // The task's worktree on T3's refs, as withTaskRefs leaves them.
  const withWorktree = withTaskRefs({ ...options, taskBranches: [branch("task/1", "C:\\wt\\task-1")] });

  it("opens on the project's checkout or a new worktree as the hand-off says", () => {
    expect(presetWorkspaceChoice(options, "current")).toEqual({ mode: "current", ref: null });
    expect(presetWorkspaceChoice(options, "new_worktree")).toEqual({ mode: "new_worktree", ref: null });
    // T3's own default of the current checkout doesn't win over the hand-off.
    expect(initialPicks(options, { workspace: "new_worktree" }, false).choice.mode).toBe("new_worktree");
  });

  it("opens on the task's own worktree when it has one, else on the dialog's usual choice", () => {
    expect(presetWorkspaceChoice(withWorktree, "task_worktree")).toEqual({ mode: "current", ref: "task/1" });
    expect(toLaunchWorkspace(withWorktree, presetWorkspaceChoice(withWorktree, "task_worktree")!)).toEqual({
      mode: "existing_worktree",
      worktreePath: "C:\\wt\\task-1",
      branch: "task/1",
    });
    // A branch with no worktree of its own isn't one to run in.
    const noWorktree = { ...options, taskBranches: [branch("task/1", null)] };
    expect(presetWorkspaceChoice(noWorktree, "task_worktree")).toBeNull();
    expect(initialPicks(noWorktree, { workspace: "task_worktree" }, false).choice).toEqual(
      initialPicks(noWorktree, {}, false).choice,
    );
  });

  it("leaves a folder that isn't a repository on its checkout", () => {
    expect(presetWorkspaceChoice({ ...options, isRepo: false }, "new_worktree")).toBeNull();
  });
});

describe("the CLIs offered for a task a machine holds", () => {
  const settings = {
    providers: [
      { id: "claude-code" as const, enabled: true },
      { id: "codex" as const, enabled: true },
    ],
    handoffMenus: { ...DEFAULT_HANDOFF_MENUS },
  };
  const engine = (readiness: Array<{ id: string; state: "ok" | "missing" }> | null) => ({
    name: "engine",
    connection: "connected" as const,
    ssh: null,
    readiness: readiness?.map((r) => ({ ...r, group: "cli" as const, detail: null, fix: null })) ?? null,
  });

  it("are the providers added and shown, whether or not they are installed here", () => {
    expect(heldHandoffClis(settings, engine(null))).toEqual([
      { harness: "claude-code", unavailable: null },
      { harness: "codex", unavailable: null },
    ]);
    expect(
      heldHandoffClis({ ...settings, handoffMenus: { ...DEFAULT_HANDOFF_MENUS, codex: false } }, undefined),
    ).toEqual([{ harness: "claude-code", unavailable: null }]);
  });

  it("say why one can't open on the machine: all of them without tmux, one without its CLI", () => {
    expect(heldHandoffClis(settings, engine([{ id: "tmux", state: "missing" }]))).toEqual([
      { harness: "claude-code", unavailable: "tmux isn't installed on engine" },
      { harness: "codex", unavailable: "tmux isn't installed on engine" },
    ]);
    expect(
      heldHandoffClis(
        settings,
        engine([
          { id: "tmux", state: "ok" },
          { id: "cli:codex", state: "missing" },
        ]),
      ),
    ).toEqual([
      { harness: "claude-code", unavailable: null },
      { harness: "codex", unavailable: "codex isn't installed on engine" },
    ]);
  });
});
