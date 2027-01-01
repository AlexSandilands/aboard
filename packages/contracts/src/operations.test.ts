import { describe, expect, it } from "vitest";
import { ModelProfile } from "./providers/modelProfiles.ts";
import { type ModelTiers } from "./providers/modelTiers.ts";
import type { OperationId } from "./operations.ts";
import {
  checkNeeds,
  HEADLESS_HARNESSES,
  missingNeeds,
  needsNote,
  type OperationContext,
  type OperationModels,
  type OperationSettings,
  resolveOperationChoice,
  resolveOperationModel,
} from "./operations.ts";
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
  it("only lets Claude Code meet the needs the other CLIs can't", () => {
    expect(missingNeeds("claude-code", ["outputSchema", "untrusted", "noTools", "userMcp", "edit"])).toEqual([]);
    expect(missingNeeds("codex", ["edit"])).toEqual([]);
    expect(missingNeeds("copilot-cli", ["outputSchema", "edit", "noTools"])).toEqual(["outputSchema", "noTools"]);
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
});

describe("resolveOperationModel: picking a provider", () => {
  it("falls back, with a note, when the preferred provider can't do what the operation needs", () => {
    // Ask needs a run with no tools, which Copilot can't give; it isn't offered, so it never counts anyway.
    const deepOnCopilot = { ...tiers, deep: { ...tiers.deep, provider: "copilot-cli" as const } };
    const r = resolveOperationModel("ask", { automation: [{ tier: "deep" }] }, settings({ modelTiers: deepOnCopilot }));
    expect(r).toMatchObject({ ok: true, provider: "claude-code", model: "opus" });
    expect(r).toMatchObject({ note: expect.stringContaining("prefers Copilot CLI, which isn't added") });
  });

  it("refuses, with the reason, when no provider can run it", () => {
    // One that is switched off is as good as not added.
    const off = settings({ providers: [{ id: "claude-code", enabled: false }] });
    expect(resolveOperationModel("ask", {}, off).ok).toBe(false);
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
});
