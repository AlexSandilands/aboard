import { describe, expect, it } from "vitest";
import type { AgentHarness } from "./providers/agentSessions.ts";
import { ModelProfile, type ModelChoice } from "./providers/modelProfiles.ts";
import { EMPTY_MODEL_TIERS, type ModelTiers } from "./providers/modelTiers.ts";
import {
  type OperationNeed,
  checkNeeds,
  gradeName,
  HEADLESS_CAPABILITIES,
  HEADLESS_HARNESSES,
  IMPORT_TICKET_NEEDS,
  mcpListOver,
  mcpProviderOf,
  mcpTryOrder,
  missingNeeds,
  needsNote,
  relaxedNotes,
  OperationId,
  OPERATIONS,
  type OperationContext,
  type OperationModels,
  type OperationSettings,
  type UserMcp,
  readOperationModels,
  resolveOperationChoice,
  resolveOperationModel,
  userMcpProviders,
  runNeeds,
  reviewerModelLine,
  t3InstanceHarness,
  applyTaskOperationModels,
  isTaskOperation,
  readTaskOperationModels,
  sameTaskOperationChoice,
  sameTaskOperationModels,
  taskChoiceModel,
  TaskOperationId,
} from "./operations.ts";
import { BRAND } from "./brand.ts";
import { requestNeeds } from "./requestShapes.ts";
import type { ProviderSetting } from "./providers/providers.ts";

const CODEX_NOTE =
  "Codex can't confine its file reads, so text anyone can write (an issue, a pull request's comments, a repository's files) could make it copy a local file into what it returns.";

const on = (...ids: ProviderSetting["id"][]): ProviderSetting[] => ids.map((id) => ({ id, enabled: true }));

const tiers: ModelTiers = {
  light: { description: null, t3: null, cli: { "claude-code": "haiku", codex: "gpt-mini" } },
  standard: { description: "Sonnet", t3: null, cli: { "claude-code": "sonnet" }, cliEffort: { "claude-code": "high" } },
  deep: {
    description: null,
    t3: { selection: { instanceId: "codex", model: "gpt-5.5", options: [] }, label: "Codex · GPT-5.5" },
    cli: { "claude-code": "opus" },
    provider: "codex",
  },
};
const codexFirst = ModelProfile.parse({
  id: "codexy",
  name: "Codexy",
  labels: ["codex"],
  description: null,
  t3: null,
  cli: { codex: "gpt-5.5-codex", "claude-code": "sonnet" },
  cliEffort: { codex: "xhigh" },
  provider: "codex",
});

const settings = (over: Partial<OperationSettings> = {}): OperationSettings => ({
  modelTiers: tiers,
  modelProfiles: [codexFirst],
  operationModels: {},
  providers: on("claude-code", "codex"),
  ...over,
});

const task = (tier: "light" | "standard" | "deep" | null, labels: string[] = []) => ({
  labels,
  suggestedModel: tier ? { tier, reason: null } : null,
});

describe("the operation registry", () => {
  it("lists every operation, with a provider-neutral default", () => {
    expect(Object.keys(OPERATIONS).sort()).toEqual([...OperationId.options].sort());
    for (const info of Object.values(OPERATIONS)) {
      const d: ModelChoice = info.default;
      expect(d === "inherit" || "tier" in d).toBe(true);
    }
    expect(OPERATIONS.ask.default).toEqual({ tier: "light" });
    expect(OPERATIONS.orchestrate.default).toEqual({ tier: "standard" });
    expect(OPERATIONS.taskRun.default).toBe("inherit");
  });

  it("only lets Claude Code meet the needs the other CLIs can't", () => {
    expect(missingNeeds("claude-code", ["outputSchema", "untrusted", "noTools", "userMcp", "edit"])).toEqual([]);
    expect(missingNeeds("codex", ["edit"])).toEqual([]);
    expect(missingNeeds("copilot-cli", ["outputSchema", "edit", "noTools"])).toEqual(["outputSchema", "noTools"]);
  });

  it("grades Codex's untrusted lockdown as relaxed, with the note a user reads", () => {
    expect(gradeName(HEADLESS_CAPABILITIES.codex.untrusted)).toBe("relaxed");
    expect(gradeName(HEADLESS_CAPABILITIES.codex.readOnly)).toBe("yes");
    expect(gradeName(HEADLESS_CAPABILITIES.codex.noTools)).toBe("relaxed");
    expect(checkNeeds("codex", ["outputSchema", "readOnly"])).toEqual({ missing: [], relaxed: [] });
    expect(checkNeeds("codex", ["outputSchema", "untrusted", "runTools"])).toEqual({
      missing: [],
      relaxed: ["untrusted"],
    });
    expect(checkNeeds("codex", ["untrusted", "noTools"])).toEqual({ missing: [], relaxed: ["untrusted", "noTools"] });
    expect(needsNote("codex", ["noTools"])).toMatch(/^Codex can't be started with no tools, so a run that needs none/);
    // Over ACP, Antigravity is held to every lockdown in full, an edit's MCP tools included.
    expect(
      checkNeeds("antigravity", ["outputSchema", "readOnly", "untrusted", "noTools", "runTools", "userMcp"]),
    ).toEqual({ missing: [], relaxed: [] });
    // Codex holds read-only runs, not edit runs, to the named tools.
    expect(checkNeeds("codex", ["userMcp"])).toEqual({ missing: [], relaxed: ["userMcp"] });
    expect(needsNote("codex", ["userMcp"])).toMatch(/^Codex holds a read-only run/);
    expect(checkNeeds("copilot-cli", ["userMcp"])).toEqual({ missing: ["userMcp"], relaxed: [] });
    expect(checkNeeds("copilot-cli", ["untrusted"])).toEqual({ missing: ["untrusted"], relaxed: [] });
    expect(checkNeeds("claude-code", ["untrusted", "readOnly", "noTools"])).toEqual({ missing: [], relaxed: [] });
    expect(needsNote("codex", ["untrusted"])).toBe(CODEX_NOTE);
    expect(needsNote("codex", ["readOnly"])).toBeNull();
    expect(needsNote("claude-code", ["untrusted"])).toBeNull();
    expect(relaxedNotes("codex")).toEqual([
      CODEX_NOTE,
      expect.stringMatching(/^Codex can't be started with no tools/),
      expect.stringMatching(/^Codex holds a read-only run/),
    ]);
    expect(relaxedNotes("claude-code")).toEqual([]);
  });

  it("lets Claude Code and Codex use the board's run tools, and not yet the Copilot CLI", () => {
    expect(missingNeeds("claude-code", ["runTools"])).toEqual([]);
    expect(missingNeeds("codex", ["runTools"])).toEqual([]);
    expect(missingNeeds("copilot-cli", ["runTools"])).toEqual(["runTools"]);
    // A PR review reads through them instead of following tool rules of its own.
    expect(OPERATIONS.prReview.needs).toEqual(["outputSchema", "readOnly", "runTools"]);
  });

  it("holds PR reviews to read-only, and keeps the lockdown for what reads text from anyone", () => {
    for (const id of ["prReview", "repoPrReview"] as const) {
      expect(requestNeeds(id)).toEqual(["outputSchema", "readOnly", "runTools"]);
      for (const harness of HEADLESS_HARNESSES) {
        expect(checkNeeds(harness, requestNeeds(id))).toEqual({ missing: [], relaxed: [] });
      }
    }
    for (const id of [
      "orchestrate",
      "improve",
      "customItem",
      "githubImport",
      "ticketImport",
      "projectChecklist",
    ] as const) {
      expect(requestNeeds(id)).toContain("untrusted");
      expect(needsNote("codex", requestNeeds(id))).toContain(CODEX_NOTE);
    }
  });

  it("reads stored operation models one by one, dropping what doesn't parse or has no setting any more", () => {
    expect(
      readOperationModels({
        ask: { tier: "deep" },
        improve: { tier: "deep" },
        nope: { tier: "deep" },
        prFix: { model: "haiku" },
        taskRun: "inherit",
      }),
    ).toEqual({ improve: { tier: "deep" }, taskRun: "inherit" });
    expect(readOperationModels(null)).toEqual({});
  });

  it("maps T3 Code's instance ids to the CLI that files the same models", () => {
    expect(t3InstanceHarness("claudeAgent")).toBe("claude-code");
    expect(t3InstanceHarness("codex")).toBe("codex");
    expect(t3InstanceHarness("antigravity")).toBe("antigravity");
    expect(t3InstanceHarness("opencode")).toBeNull();
  });
});

describe("resolveOperationChoice: precedence", () => {
  const cases: Array<{
    name: string;
    op: OperationId;
    ctx: OperationContext;
    board?: OperationModels;
    want: { source: string; id?: string; explicit?: string };
  }> = [
    { name: "the default when nothing is set", op: "ask", ctx: {}, want: { source: "default", id: "light" } },
    {
      name: "the board over the default",
      op: "issueImport",
      ctx: {},
      board: { issueImport: { tier: "deep" } },
      want: { source: "board", id: "deep" },
    },
    {
      name: "the automation over the board",
      op: "orchestrate",
      ctx: { automation: [{ tier: "light" }] },
      board: { orchestrate: { tier: "deep" } },
      want: { source: "automation", id: "light" },
    },
    {
      name: "the automation's config over its action's own choice",
      op: "customTask",
      ctx: { automation: [{ tier: "deep" }, { tier: "light" }], task: task("standard") },
      want: { source: "automation", id: "deep" },
    },
    {
      name: "an inherit config passes to the action's own choice",
      op: "customTask",
      ctx: { automation: ["inherit", { tier: "light" }], task: task("standard") },
      want: { source: "automation", id: "light" },
    },
    {
      name: "the task's override over the project's and the board's",
      op: "boardReviewer",
      ctx: { taskOverride: { tier: "light" }, projectOverride: { tier: "deep" } },
      board: { boardReviewer: { tier: "deep" } },
      want: { source: "task", id: "light" },
    },
    {
      name: "the project's override when the task inherits",
      op: "reviewer",
      ctx: { taskOverride: null, projectOverride: { provider: "codex", model: "gpt-5.5" } },
      want: { source: "project", explicit: "gpt-5.5" },
    },
    {
      name: "a task's choice only for operations that take one",
      op: "launch",
      ctx: { taskOverride: { tier: "light" }, task: task("deep") },
      want: { source: "tier", id: "deep" },
    },
    {
      name: "the task's own model for an operation over the automation's and the board's",
      op: "taskRun",
      ctx: {
        taskOverride: { provider: "codex", model: "gpt-5.5" },
        automation: [{ tier: "light" }],
        task: task("deep"),
      },
      board: { taskRun: { tier: "standard" } },
      want: { source: "task", explicit: "gpt-5.5" },
    },
    {
      name: "a task's inherit for an operation follows the automation",
      op: "prFix",
      ctx: { taskOverride: "inherit", automation: [{ tier: "light" }], task: task("deep") },
      want: { source: "automation", id: "light" },
    },
    {
      name: "the project's reviewer model never reaches an operation that isn't a review",
      op: "customTask",
      ctx: { projectOverride: { tier: "light" }, task: task("deep") },
      want: { source: "tier", id: "deep" },
    },
    {
      name: "a task-scoped inherit takes a label's custom model over the task's tier",
      op: "taskRun",
      ctx: { task: task("deep", ["Codex"]) },
      want: { source: "label", id: "codexy" },
    },
    {
      name: "a task-scoped inherit with no tier falls back to light",
      op: "prFix",
      ctx: { task: task(null) },
      want: { source: "fallback", id: "light" },
    },
    {
      name: "a board setting of inherit defers to the operation's default",
      op: "issueImport",
      ctx: { task: task("deep") },
      board: { issueImport: "inherit" },
      want: { source: "default", id: "light" },
    },
    {
      name: "a board setting of inherit on an operation on a task skips its default for the task's model",
      op: "prReview",
      ctx: { task: task("deep") },
      board: { prReview: "inherit" },
      want: { source: "tier", id: "deep" },
    },
    {
      name: "an operation without a task never takes a task's model",
      op: "customDetached",
      ctx: { task: task("deep", ["codex"]), automation: ["inherit"] },
      want: { source: "default", id: "light" },
    },
    ...(["launch", "customTask"] as const).map((op) => ({
      name: `a stored model for ${op}, which has no setting any more, is passed over`,
      op,
      ctx: { task: task("standard") },
      board: { [op]: { tier: "deep" } } as OperationModels,
      want: { source: "tier", id: "standard" },
    })),
    ...(["ask", "projectChecklist", "customDetached"] as const).map((op) => ({
      name: `a stored model for ${op}, which has no setting any more, is passed over`,
      op,
      ctx: {},
      board: { [op]: { tier: "deep" } } as OperationModels,
      want: { source: "default", id: "light" },
    })),
  ];
  it.each(cases)("$name", ({ op, ctx, board, want }) => {
    const choice = resolveOperationChoice(op, ctx, settings({ operationModels: board ?? {} }));
    expect({ source: choice.source, id: choice.profile?.id, explicit: choice.explicit?.model }).toEqual({
      source: want.source,
      id: want.id,
      explicit: want.explicit,
    });
  });

  it("passes over a deleted custom model with a note, to the next setting", () => {
    const choice = resolveOperationChoice(
      "taskRun",
      { automation: [{ profile: "gone" }], task: task("standard") },
      settings({ operationModels: { taskRun: { profile: "gone-too" } } }),
    );
    expect(choice).toMatchObject({ source: "tier", profile: { id: "standard" } });
    expect(choice.note).toContain('"gone" set for Task runs no longer exists');
    expect(choice.note).toContain('"gone-too"');
  });
});

describe("resolveOperationModel: picking a provider", () => {
  it("runs a tier on its preferred provider when it is added, on and capable", () => {
    const r = resolveOperationModel("taskRun", { task: task("deep") }, settings());
    expect(r).toMatchObject({ ok: true, provider: "codex", model: "gpt-5.5", effort: null, source: "tier" });
    // The T3 model stood in for the Codex CLI model the tier doesn't set: no effort goes with it.
  });

  it("carries a custom model's effort with its CLI model", () => {
    const r = resolveOperationModel("taskRun", { task: task(null, ["codex"]) }, settings());
    expect(r).toMatchObject({ ok: true, provider: "codex", model: "gpt-5.5-codex", effort: "xhigh", source: "label" });
  });

  it("falls back, with a note, when the preferred provider isn't on", () => {
    const off = settings({
      providers: [
        { id: "codex", enabled: false },
        { id: "claude-code", enabled: true },
      ],
    });
    const r = resolveOperationModel("taskRun", { task: task("deep") }, off);
    expect(r).toMatchObject({ ok: true, provider: "claude-code", model: "opus" });
    expect(r).toMatchObject({ note: expect.stringContaining("prefers Codex, which isn't added and switched on") });
  });

  it("falls back, with a note, when the preferred provider can't do what the operation needs", () => {
    // Ask needs a run with no tools, which Copilot can't give; it isn't offered, so it never counts anyway.
    const deepOnCopilot = { ...tiers, deep: { ...tiers.deep, provider: "copilot-cli" as const } };
    const r = resolveOperationModel("ask", { automation: [{ tier: "deep" }] }, settings({ modelTiers: deepOnCopilot }));
    expect(r).toMatchObject({ ok: true, provider: "claude-code", model: "opus" });
    expect(r).toMatchObject({ note: expect.stringContaining("prefers Copilot CLI, which isn't added") });
  });

  it("runs a relaxed provider like any other, with its note", () => {
    const r = resolveOperationModel("orchestrate", { automation: [{ tier: "deep" }] }, settings());
    expect(r).toMatchObject({ ok: true, provider: "codex", model: "gpt-5.5" });
    expect(r).toMatchObject({ warning: CODEX_NOTE, note: CODEX_NOTE });
  });

  it("runs PR review on Codex alone in full, and issue import and checklists with its note", () => {
    const codexOnly = settings({ providers: on("codex") });
    expect(resolveOperationModel("prReview", {}, codexOnly)).toMatchObject({
      ok: true,
      provider: "codex",
      source: "default",
      warning: null,
    });
    for (const op of ["issueImport", "projectChecklist"] as const) {
      expect(resolveOperationModel(op, {}, codexOnly)).toMatchObject({
        ok: true,
        provider: "codex",
        source: "default",
        warning: CODEX_NOTE,
        note: expect.stringContaining(CODEX_NOTE),
      });
    }
  });

  it("falls back in the Providers page's order, whichever was switched on first, with no preference for a lockdown", () => {
    // A tier that prefers nothing and has no CLI models: the first provider on the page runs it.
    const bare = { ...tiers, standard: { description: null, t3: null, cli: {} } };
    const order = (...ids: ProviderSetting["id"][]) => settings({ modelTiers: bare, providers: on(...ids) });
    for (const added of [order("codex", "claude-code"), order("claude-code", "codex")]) {
      expect(resolveOperationModel("orchestrate", {}, added)).toMatchObject({
        ok: true,
        provider: "claude-code",
        warning: null,
        note: null,
      });
    }
    expect(resolveOperationModel("orchestrate", {}, order("antigravity", "codex"))).toMatchObject({
      ok: true,
      provider: "codex",
      warning: CODEX_NOTE,
    });
  });

  it("runs a tier on its preferred relaxed provider whatever picked the tier", () => {
    const standardCodex = settings({ modelTiers: { ...tiers, standard: { ...tiers.standard, provider: "codex" } } });
    // Only the operation's default picked the standard tier; its preferred provider still runs it.
    expect(resolveOperationModel("orchestrate", {}, standardCodex)).toMatchObject({
      ok: true,
      provider: "codex",
      source: "default",
      warning: CODEX_NOTE,
    });
    // The task's own model, through the board's inherit. A PR review needs no lockdown, so no note.
    expect(
      resolveOperationModel("prReview", { task: task("deep") }, settings({ operationModels: { prReview: "inherit" } })),
    ).toMatchObject({ ok: true, provider: "codex", source: "tier", warning: null });
    expect(
      resolveOperationModel(
        "issueImport",
        {},
        settings({ modelTiers: { ...tiers, light: { ...tiers.light, provider: "codex" } } }),
      ),
    ).toMatchObject({ ok: true, provider: "codex", model: "gpt-mini", warning: CODEX_NOTE });
    // The preferred provider switched off: the next in the order runs it, with no note.
    const deepOff = settings({ providers: [{ id: "codex", enabled: false }, ...on("claude-code")] });
    expect(resolveOperationModel("prReview", { automation: [{ tier: "deep" }] }, deepOff)).toMatchObject({
      ok: true,
      provider: "claude-code",
      warning: null,
    });
  });

  it("runs the structured operations of the user's own input on Codex, a no-tools one with its note", () => {
    const codexOnly = settings({ providers: on("codex") });
    expect(resolveOperationModel("boardReviewer", {}, codexOnly)).toMatchObject({
      ok: true,
      provider: "codex",
      warning: null,
    });
    // Ask has no tools, which Codex runs read-only in an empty folder instead.
    expect(resolveOperationModel("ask", {}, codexOnly)).toMatchObject({
      ok: true,
      provider: "codex",
      warning: expect.stringContaining("Codex can't be started with no tools"),
    });
    // A ticket import reads through the user's own MCP servers: on Codex alone, there, with its notes.
    expect(resolveOperationModel("issueImport", { needs: IMPORT_TICKET_NEEDS }, codexOnly)).toMatchObject({
      ok: true,
      provider: "codex",
      warning: expect.stringContaining("Codex holds a read-only run"),
    });
  });

  it("takes the first provider on the page that has a model for the tier", () => {
    const light = { ...tiers, light: { description: null, t3: null, cli: { codex: "gpt-mini" } } };
    const r = resolveOperationModel(
      "customDetached",
      {},
      settings({ modelTiers: light, providers: on("copilot-cli", "codex", "claude-code") }),
    );
    expect(r).toMatchObject({ ok: true, provider: "codex", model: "gpt-mini" });
  });

  it("runs the first capable provider's default model when no provider has one, and says so", () => {
    // A ticket import runs on the provider chosen for the user's own MCP servers, here Claude Code.
    const r = resolveOperationModel(
      "issueImport",
      { needs: IMPORT_TICKET_NEEDS },
      settings({
        modelTiers: { ...EMPTY_MODEL_TIERS, light: { description: null, t3: null, cli: { codex: "x" } } },
      }),
    );
    expect(r).toMatchObject({ ok: true, provider: "claude-code", model: null, effort: null });
    expect(r).toMatchObject({ note: expect.stringContaining("has no Claude Code model") });
    // An empty tier is the CLI's default as always, with nothing to say.
    const empty = resolveOperationModel("ask", {}, settings({ modelTiers: EMPTY_MODEL_TIERS }));
    expect(empty).toMatchObject({ ok: true, provider: "claude-code", model: null, note: null });
  });

  it("skips disabled, missing and incapable providers", () => {
    const r = resolveOperationModel(
      "ask",
      {},
      settings({
        providers: [
          { id: "codex", enabled: false },
          { id: "t3-code", enabled: true },
          { id: "antigravity", enabled: true },
          { id: "claude-code", enabled: true },
        ],
      }),
    );
    expect(r).toMatchObject({ ok: true, provider: "claude-code", model: "haiku" });
  });

  it("asks a run's extra needs of the provider too", () => {
    const codexOnly = settings({ providers: on("codex") });
    expect(resolveOperationModel("customTask", { task: task("light") }, codexOnly)).toMatchObject({
      ok: true,
      provider: "codex",
    });
    // The user's own MCP servers run on the only provider switched on, with its note.
    expect(resolveOperationModel("customTask", { task: task("light"), needs: ["userMcp"] }, codexOnly)).toMatchObject({
      ok: true,
      provider: "codex",
      warning: expect.stringContaining("Codex holds a read-only run"),
    });
  });

  it("refuses, with the reason, when no provider can run it", () => {
    expect(resolveOperationModel("ask", {}, settings({ providers: on("copilot-cli") }))).toEqual({
      ok: false,
      reason:
        "Ask needs a provider that can return structured output and run with no tools; add one in Settings → Providers.",
      providerFor: " that can return structured output and run with no tools",
    });
    expect(resolveOperationModel("launch", {}, settings({ providers: [] }))).toEqual({
      ok: false,
      reason: "New sessions needs a provider; add one in Settings → Providers.",
      providerFor: "",
    });
  });

  it("runs a typed model on its own provider only, with an effort that provider takes", () => {
    const typed = (choice: ModelChoice) => settings({ operationModels: { orchestrate: choice } });
    expect(
      resolveOperationModel("orchestrate", {}, typed({ provider: "claude-code", model: "opus", effort: "max" })),
    ).toMatchObject({ ok: true, provider: "claude-code", model: "opus", effort: "max", source: "board" });
    expect(
      resolveOperationModel(
        "taskRun",
        { automation: [{ provider: "codex", model: "x", effort: "turbo" as never }] },
        settings(),
      ),
    ).toMatchObject({ ok: true, provider: "codex", model: "x", effort: null });
    // Served its tools by the board, Orchestrate runs on Codex too, with Codex's note.
    expect(resolveOperationModel("orchestrate", {}, typed({ provider: "codex", model: "gpt-5.5" }))).toMatchObject({
      ok: true,
      provider: "codex",
      warning: expect.stringContaining("can't confine"),
    });
    // The provider picked for the user's own MCP servers wins over a typed model on another.
    expect(
      resolveOperationModel(
        "customDetached",
        {
          automation: [{ provider: "codex", model: "gpt-5.5" }],
          needs: ["userMcp"],
          mcpProvider: { provider: "claude-code", where: "set on this automation" },
        },
        settings(),
      ),
    ).toEqual({
      ok: false,
      reason:
        "Custom automations without a task is set to run gpt-5.5 on Codex, but it uses your own MCP servers, which run on Claude Code (set on this automation).",
    });
    // A typed model on a relaxed provider runs, with its note.
    const relaxed = resolveOperationModel(
      "orchestrate",
      {},
      settings({ operationModels: { orchestrate: { provider: "codex", model: "gpt-5.5" } } }),
    );
    expect(relaxed).toMatchObject({ ok: true, provider: "codex", warning: expect.stringContaining("can't confine") });
    expect(resolveOperationModel("orchestrate", {}, typed({ provider: "copilot-cli", model: "gpt-5.5" }))).toEqual({
      ok: false,
      reason: "Orchestrate is set to run gpt-5.5 on Copilot CLI, which can't run it yet.",
    });
    // Added and on, Antigravity runs every operation, read-only and locked-down ones included.
    const agy = (op: "taskRun" | "boardReviewer" | "prReview" | "customTask", needs: OperationNeed[] = []) =>
      resolveOperationModel(
        op,
        { needs },
        settings({
          providers: [{ id: "antigravity", enabled: true, cliPath: null }],
          operationModels: { [op]: { provider: "antigravity", model: "gemini-4-neon-high", effort: "high" } },
        }),
      );
    // The model id names its level, which agy takes instead of an effort: the run records none.
    expect(agy("taskRun")).toMatchObject({
      ok: true,
      provider: "antigravity",
      model: "gemini-4-neon-high",
      effort: null,
    });
    expect(agy("boardReviewer")).toMatchObject({ ok: true, provider: "antigravity", warning: null });
    expect(agy("prReview")).toMatchObject({ ok: true, provider: "antigravity", warning: null });
    // The user's own MCP servers, on the only provider switched on: an edit is held to them too.
    expect(agy("customTask", ["userMcp"])).toMatchObject({ ok: true, provider: "antigravity", warning: null });
  });
});

describe("the reviewer subagent's line", () => {
  it("says nothing while the reviewer inherits the task's model", () => {
    expect(reviewerModelLine({ task: task("deep") }, settings())).toBeNull();
  });

  it("names the model above the task's, with the Claude Code way to pick it", () => {
    expect(
      reviewerModelLine({ task: task("deep") }, settings({ operationModels: { reviewer: { tier: "standard" } } })),
    ).toBe(
      'Run the reviewer on the standard tier (Sonnet): in Claude Code pass `model: "sonnet"` to the Agent tool; elsewhere pick that model if your harness lets you, else use your own.',
    );
    expect(reviewerModelLine({ taskOverride: { provider: "codex", model: "gpt-5.5" } }, settings())).toBe(
      "Run the reviewer on `gpt-5.5` (Codex): pick that model if your harness lets you, else use your own.",
    );
  });
});

describe("runNeeds", () => {
  it("turns what a run asks into the needs the resolver checks providers against", () => {
    expect(runNeeds({ access: "edit" })).toEqual(["edit"]);
    expect(runNeeds({ access: "read-only" })).toEqual([]);
    expect(runNeeds({ access: "read-only", isolated: true })).toEqual(["readOnly"]);
    expect(runNeeds({ access: "read-only", isolated: true, untrusted: true })).toEqual(["untrusted"]);
    expect(runNeeds({ access: "none", outputSchema: {} })).toEqual(["noTools", "outputSchema"]);
    expect(runNeeds({ access: "read-only", untrusted: true, tools: ["mcp__jira__get_issue"] })).toEqual([
      "untrusted",
      "userMcp",
    ]);
    expect(runNeeds({ access: "read-only", untrusted: true, runTools: true, outputSchema: {} })).toEqual([
      "outputSchema",
      "untrusted",
      "runTools",
    ]);
  });
});

describe("the provider for the user's own MCP servers", () => {
  const jira = { provider: "codex" as const, where: "set on the ticket system Jira" };
  const uses = (lists: UserMcp["lists"], servers = ["jira"]) => ({ userMcp: { servers, lists } });
  const ticket = (ctx: Parameters<typeof resolveOperationModel>[1] = {}, over: Partial<OperationSettings> = {}) =>
    resolveOperationModel("issueImport", { needs: ["userMcp"], ...ctx }, settings(over));

  it("is the one picked, else the first that has the servers, else the first that hasn't said", () => {
    const all = ["claude-code", "codex", "antigravity"] as const;
    const both = uses({ "claude-code": ["jira"], codex: ["jira"] });
    expect(mcpProviderOf({ mcpProvider: jira, ...both }, all)).toEqual(jira);
    expect(mcpProviderOf(both, all)).toEqual({ provider: "claude-code", where: "it has jira" });
    expect(mcpProviderOf(uses({ "claude-code": [], codex: ["linear", "jira"] }), all)?.provider).toBe("codex");
    expect(mcpProviderOf(uses({ "claude-code": [], codex: null }), all)?.provider).toBe("codex");
    expect(mcpProviderOf(uses({ "claude-code": [], codex: [], antigravity: ["linear"] }), all)).toBeNull();
    // Split over two providers is not all of them.
    const split = { "claude-code": ["jira"], codex: ["linear"], antigravity: [] };
    expect(mcpProviderOf(uses(split, ["jira", "linear"]), all)).toBeNull();
    // Nothing to look for, or nowhere looked: the first.
    expect(mcpProviderOf({}, all)?.provider).toBe("claude-code");
    // One known to work there is tried before an earlier one that may be signed out, which still counts after it.
    const ready = (...ids: AgentHarness[]) => ({ userMcp: { ...both.userMcp, ready: ids } });
    expect(mcpProviderOf(ready("codex"), all)?.provider).toBe("codex");
    expect(mcpProviderOf(ready("antigravity"), all)?.provider).toBe("claude-code");
    expect(mcpTryOrder(all, ["antigravity", "codex"])).toEqual(["codex", "antigravity", "claude-code"]);
  });

  it("has servers over several machines only where one of them has them all", () => {
    const both = ["jira", "github"];
    expect(mcpListOver([["jira"], ["github"]], both)).toEqual(["jira"]);
    expect(mcpListOver([[], ["github"]], both)).toEqual(["github"]);
    expect(mcpListOver([["jira"], ["github", "jira"]], both)).toEqual(["github", "jira"]);
    // One that hasn't said may have them, unless another is known to.
    expect(mcpListOver([["jira"], null], both)).toBeNull();
    expect(mcpListOver([["jira", "github"], null], both)).toEqual(["jira", "github"]);
    expect(mcpListOver([], both)).toBeNull();
  });

  it("runs only on that provider, whatever the Providers order or the tier prefers", () => {
    const onCodex = uses({ "claude-code": [], codex: ["jira"] });
    expect(ticket(onCodex)).toMatchObject({ ok: true, provider: "codex", model: "gpt-mini" });
    const onClaude = uses({ "claude-code": ["jira"], codex: [] });
    expect(ticket(onClaude)).toMatchObject({ ok: true, provider: "claude-code", model: "haiku" });
    expect(ticket({ ...onClaude, mcpProvider: jira })).toMatchObject({ ok: true, provider: "codex" });
    // The deep tier prefers Codex; the server is in Claude Code, so the note says why it ran there.
    expect(ticket({ ...onClaude, automation: [{ tier: "deep" }] })).toMatchObject({
      ok: true,
      provider: "claude-code",
      model: "opus",
      note: expect.stringContaining("prefers Codex, but your own MCP servers run on Claude Code (it has jira)"),
    });
  });

  it("tries them in the Providers page's order, whichever was switched on first", () => {
    const reversed = settings({ providers: on("antigravity", "codex", "claude-code") });
    expect(userMcpProviders(reversed, ["userMcp"])).toEqual(["claude-code", "codex", "antigravity"]);
    // A ticket import and an automation without a task alike.
    const both = {
      needs: ["userMcp" as const],
      ...uses({ "claude-code": ["jira"], codex: ["jira"], antigravity: ["jira"] }),
    };
    for (const op of ["issueImport", "customDetached"] as const) {
      expect(resolveOperationModel(op, both, reversed)).toMatchObject({ ok: true, provider: "claude-code" });
    }
  });

  it("looks for the servers only where a typed model runs", () => {
    const typed = { operationModels: { issueImport: { provider: "codex" as const, model: "gpt-mini" } } };
    const both = uses({ "claude-code": ["jira"], codex: ["jira"] });
    expect(ticket(both, typed)).toMatchObject({ ok: true, provider: "codex" });
    expect(ticket(uses({ "claude-code": ["jira"], codex: [] }), typed)).toEqual({
      ok: false,
      reason: 'Issue import uses the MCP server "jira", and Codex doesn\'t have it. Set it up there first.',
    });
  });

  it("refuses, naming the server, when none has it", () => {
    expect(ticket(uses({ "claude-code": [], codex: ["linear"] }))).toEqual({
      ok: false,
      reason:
        'Issue import uses the MCP server "jira", and no provider has it (looked in Claude Code and Codex). Set it up there first.',
    });
  });

  it("refuses, with the reason, when the one picked can't run it", () => {
    expect(ticket({ mcpProvider: { provider: "antigravity", where: "set on the ticket system Jira" } })).toEqual({
      ok: false,
      reason:
        "Issue import uses your own MCP servers, which run on Antigravity (set on the ticket system Jira), and Antigravity isn't added and switched on in Settings → Providers.",
    });
    expect(
      ticket({ mcpProvider: jira }, { operationModels: { issueImport: { provider: "claude-code", model: "haiku" } } }),
    ).toEqual({
      ok: false,
      reason:
        "Issue import is set to run haiku on Claude Code, but it uses your own MCP servers, which run on Codex (set on the ticket system Jira).",
    });
    // With no provider at all, the usual refusal.
    expect(ticket({ mcpProvider: jira }, { providers: [] })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("needs a provider"),
    });
  });

  it("leaves a run that doesn't use them alone", () => {
    expect(resolveOperationModel("prReview", uses({ codex: ["jira"] }), settings())).toMatchObject({
      ok: true,
      provider: "claude-code",
    });
  });
});

describe("runNeeds and the user's own MCP servers", () => {
  it("asks for them only for a rule naming a server of the user's", () => {
    expect(runNeeds({ access: "edit", tools: ["mcp__jira__get_issue"] })).toEqual(["edit", "userMcp"]);
    expect(runNeeds({ access: "edit", tools: ["mcp__jira"] })).toEqual(["edit", "userMcp"]);
    // A built-in tool's rule and the board's own server need nothing more.
    expect(runNeeds({ access: "edit", tools: ["WebFetch", "Skill(review)"] })).toEqual(["edit"]);
    expect(runNeeds({ access: "edit", tools: [`mcp__${BRAND.id}__get_task`] })).toEqual(["edit"]);
    expect(runNeeds({ access: "read-only", deniedTools: ["mcp__jira__delete*"] })).toEqual(["userMcp"]);
  });
});

describe("a task's operation models", () => {
  it("are the operations Sail runs on one task, and no other", () => {
    expect(TaskOperationId.options.filter((op) => !isTaskOperation(op))).toEqual([]);
    expect(OperationId.options.filter(isTaskOperation).toSorted()).toEqual(TaskOperationId.options.toSorted());
  });

  const neon = {
    t3: {
      selection: { instanceId: "opencode", model: "neon", options: [{ id: "reasoning", value: "high" }] },
      label: "Neon",
    },
  };

  it("read each stored entry on its own, dropping empty picks and what doesn't parse", () => {
    expect(
      readTaskOperationModels({
        taskRun: { model: { tier: "deep" }, runs: "terminal" },
        prFix: { model: "inherit" },
        customTask: { model: { tier: "huge" } },
        prReview: { model: { tier: "light" } },
      }),
    ).toEqual({ taskRun: { model: { tier: "deep" }, runs: "terminal" } });
    expect(readTaskOperationModels({ taskRun: neon, prFix: { model: "inherit", runs: "headless" } })).toEqual({
      taskRun: neon,
      prFix: { model: "inherit", runs: "headless" },
    });
    expect(readTaskOperationModels({ taskRun: { tier: "deep" } })).toEqual({});
    expect(readTaskOperationModels(null)).toEqual({});
    expect(readTaskOperationModels("[]")).toEqual({});
  });

  it("change only the operations named; null or an empty pick clears one, null clears them all", () => {
    const current = { taskRun: { model: { tier: "deep" as const } }, prFix: { model: { tier: "light" as const } } };
    expect(applyTaskOperationModels(current, { prFix: null, customTask: neon })).toEqual({
      taskRun: { model: { tier: "deep" } },
      customTask: neon,
    });
    expect(applyTaskOperationModels(current, { taskRun: { model: "inherit" } })).toEqual({
      prFix: { model: { tier: "light" } },
    });
    expect(applyTaskOperationModels(current, null)).toEqual({});
  });

  it("the model a pick runs on: none for a T3 Code pick", () => {
    expect(taskChoiceModel({ model: { tier: "deep" }, runs: "terminal" })).toEqual({ tier: "deep" });
    expect(taskChoiceModel(neon)).toBeNull();
    expect(taskChoiceModel(undefined)).toBeNull();
  });

  it("compare by model, how it runs and T3 options, not by key or option order", () => {
    expect(
      sameTaskOperationModels(
        { taskRun: { model: { tier: "deep" } }, prFix: { model: { tier: "light" } } },
        { prFix: { model: { tier: "light" } }, taskRun: { model: { tier: "deep" } } },
      ),
    ).toBe(true);
    expect(sameTaskOperationModels({ taskRun: { model: { tier: "deep" } } }, {})).toBe(false);
    expect(sameTaskOperationChoice({ model: { tier: "deep" }, runs: "terminal" }, { model: { tier: "deep" } })).toBe(
      false,
    );
    const options = [
      { id: "reasoning", value: "high" },
      { id: "fastMode", value: true },
    ];
    const a = { t3: { selection: { instanceId: "opencode", model: "neon", options }, label: "Neon" } };
    const b = {
      t3: { selection: { instanceId: "opencode", model: "neon", options: options.toReversed() }, label: "Neon · High" },
    };
    expect(sameTaskOperationChoice(a, b)).toBe(true);
    expect(sameTaskOperationChoice(a, neon)).toBe(false);
    expect(sameTaskOperationChoice(a, { model: { tier: "deep" } })).toBe(false);
  });
});
