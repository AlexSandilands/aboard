import { describe, expect, it } from "vitest";
import { type AgentHarness, LAUNCHABLE_HARNESSES } from "./agentSessions.ts";
import { BRAND } from "./brand.ts";
import { EMPTY_MODEL_TIERS, ModelTiers } from "./modelTiers.ts";
import {
  bypassFlags,
  CliModel,
  isTaskWindowName,
  newSessionArgv,
  sessionLabel,
  taskWindowName,
} from "./sessionLaunch.ts";
import { profileCliEffort, profileCliModel, tierProfile } from "./modelProfiles.ts";

const tierCliModel = (tiers: ModelTiers, tier: "light" | "deep", harness: AgentHarness) =>
  profileCliModel(tierProfile(tiers, tier), harness);
const tierCliEffort = (tiers: ModelTiers, tier: "light" | "deep", harness: AgentHarness) =>
  profileCliEffort(tierProfile(tiers, tier), harness);

const ID = "b76a4a91-3196-48df-a421-9a32d5ac9978";

describe("new session argv", () => {
  it("starts Antigravity with its model, its effort and the prompt fused to -i=, with no id or name", () => {
    expect(LAUNCHABLE_HARNESSES).toContain("antigravity");
    expect(
      newSessionArgv({
        harness: "antigravity",
        sessionId: ID,
        model: "gemini-4-neon-high",
        effort: "xhigh",
        name: "Implementing #4",
        prompt: "Go",
      }),
    ).toEqual(["agy", "--model", "gemini-4-neon-high", "--effort", "xhigh", "-i=Go"]);
    // agy reads `-i -x` or `-i --continue` as flags; fused, a prompt that starts with "-" stays the prompt.
    for (const prompt of ["- Go", "--continue", "-i=x"]) {
      expect(newSessionArgv({ harness: "antigravity", sessionId: null, model: null, name: "n", prompt })).toEqual([
        "agy",
        `-i=${prompt}`,
      ]);
    }
  });

  it("gives each harness its own flags: Copilot CLI's -i and --reasoning-effort reach no other CLI", () => {
    const COPILOT_ONLY = ["-i", "--reasoning-effort"];
    for (const harness of LAUNCHABLE_HARNESSES) {
      const argv = newSessionArgv({ harness, sessionId: ID, model: null, effort: "high", name: "n", prompt: "p" });
      for (const flag of COPILOT_ONLY)
        expect(argv.includes(flag), `${harness} ${flag}`).toBe(harness === "copilot-cli");
    }
  });

  it("passes Claude Code the prompt as its last argument, after the model, id and name", () => {
    expect(
      newSessionArgv({ harness: "claude-code", sessionId: ID, model: "opus", name: "Implementing #4", prompt: "Go" }),
    ).toEqual(["claude", "--model", "opus", "--session-id", ID, "--name", "Implementing #4", "--", "Go"]);
  });

  it("starts Copilot CLI interactively with -i, and leaves the model out for the CLI's default", () => {
    expect(
      newSessionArgv({ harness: "copilot-cli", sessionId: ID, model: null, name: "Planning #4", prompt: "Plan" }),
    ).toEqual(["copilot", "--session-id", ID, "--name", "Planning #4", "-i", "Plan"]);
  });

  it("starts Codex with its model, its effort as a config key and the prompt after --, with no id or name", () => {
    expect(
      newSessionArgv({
        harness: "codex",
        sessionId: null,
        model: "gpt-6.1-sol",
        effort: "xhigh",
        name: "Implementing #4",
        prompt: "- Go",
      }),
    ).toEqual(["codex", "--model", "gpt-6.1-sol", "-c", "model_reasoning_effort=xhigh", "--", "- Go"]);
    // A level Codex doesn't take is left off; an id given anyway is ignored, as Codex picks its own.
    expect(
      newSessionArgv({
        harness: "codex",
        sessionId: ID,
        model: null,
        effort: "turbo" as never,
        name: "n",
        prompt: "p",
      }),
    ).toEqual(["codex", "--", "p"]);
    expect(() =>
      newSessionArgv({ harness: "claude-code", sessionId: null, model: null, name: "n", prompt: "p" }),
    ).toThrow(/needs a session id/);
  });

  it("passes the effort after the model, as each CLI names the flag", () => {
    expect(
      newSessionArgv({
        harness: "claude-code",
        sessionId: ID,
        model: "opus",
        effort: "high",
        name: "Implementing #4",
        prompt: "Go",
      }),
    ).toEqual([
      "claude",
      "--model",
      "opus",
      "--effort",
      "high",
      "--session-id",
      ID,
      "--name",
      "Implementing #4",
      "--",
      "Go",
    ]);
    expect(
      newSessionArgv({
        harness: "copilot-cli",
        sessionId: ID,
        model: "gpt-5.4",
        effort: "none",
        name: "Planning #4",
        prompt: "Plan",
      }),
    ).toEqual([
      "copilot",
      "--model",
      "gpt-5.4",
      "--reasoning-effort",
      "none",
      "--session-id",
      ID,
      "--name",
      "Planning #4",
      "-i",
      "Plan",
    ]);
    // An effort alone is still passed: the CLI applies it to its default model.
    expect(
      newSessionArgv({
        harness: "claude-code",
        sessionId: ID,
        model: null,
        effort: "low",
        name: "n",
        prompt: "p",
      }).slice(0, 3),
    ).toEqual(["claude", "--effort", "low"]);
    expect(
      newSessionArgv({ harness: "claude-code", sessionId: ID, model: null, effort: null, name: "n", prompt: "p" }),
    ).not.toContain("--effort");
  });

  it("adds each CLI's bypass flag before the prompt only for bypass", () => {
    expect(
      newSessionArgv({
        harness: "claude-code",
        sessionId: ID,
        model: "opus",
        permissions: "bypass",
        name: "n",
        prompt: "Go",
      }),
    ).toEqual([
      "claude",
      "--model",
      "opus",
      "--dangerously-skip-permissions",
      "--session-id",
      ID,
      "--name",
      "n",
      "--",
      "Go",
    ]);
    expect(
      newSessionArgv({
        harness: "codex",
        sessionId: null,
        model: null,
        permissions: "bypass",
        name: "n",
        prompt: "Go",
      }),
    ).toEqual(["codex", "--dangerously-bypass-approvals-and-sandbox", "--", "Go"]);
    expect(
      newSessionArgv({
        harness: "copilot-cli",
        sessionId: ID,
        model: null,
        permissions: "bypass",
        name: "n",
        prompt: "p",
      }),
    ).toContain("--allow-all-tools");
    expect(
      newSessionArgv({
        harness: "antigravity",
        sessionId: null,
        model: null,
        permissions: "bypass",
        name: "n",
        prompt: "Go",
      }),
    ).toEqual(["agy", "--dangerously-skip-permissions", "-i=Go"]);
    for (const harness of LAUNCHABLE_HARNESSES) {
      expect(bypassFlags(harness)).not.toEqual([]);
      for (const permissions of ["default", undefined] as const) {
        const argv = newSessionArgv({ harness, sessionId: ID, model: null, permissions, name: "n", prompt: "p" });
        for (const flag of bypassFlags(harness)) expect(argv, `${harness} ${permissions}`).not.toContain(flag);
      }
    }
  });

  it("labels sessions by mode", () => {
    expect(sessionLabel("work", 4)).toBe("Implementing #4");
    expect(sessionLabel("plan", 4)).toBe("Planning #4");
    expect(sessionLabel("orchestrate", 4)).toBe("Orchestrating #4");
    expect(sessionLabel("followup", 4)).toBe("Follow-up on #4");
  });
});

describe("models and windows", () => {
  it.each(["opus", "claude-opus-5-5[1m]", "gpt-5.4", "anthropic/claude@latest"])("accepts the model %s", (m) =>
    expect(CliModel.safeParse(m).success).toBe(true),
  );
  it.each(["opus; calc", "a b", '"x"', "$(x)", "50%"])("refuses the model %j", (m) =>
    expect(CliModel.safeParse(m).success).toBe(false),
  );

  it("reads a tier's model for a CLI, treating blank or no tier as the CLI's default", () => {
    const tiers = {
      ...EMPTY_MODEL_TIERS,
      deep: { description: null, t3: null, cli: { "claude-code": "opus", "copilot-cli": "  " } },
    };
    expect(tierCliModel(tiers, "deep", "claude-code")).toBe("opus");
    expect(tierCliModel(tiers, "deep", "copilot-cli")).toBeNull();
    expect(tierCliModel(tiers, "light", "claude-code")).toBeNull();
  });

  it("reads a tier's effort for a CLI only while it has a model there", () => {
    const tiers = ModelTiers.parse({
      ...EMPTY_MODEL_TIERS,
      deep: {
        description: null,
        t3: null,
        cli: { "claude-code": "opus" },
        cliEffort: { "claude-code": "max", "copilot-cli": "low" },
      },
    });
    expect(tierCliEffort(tiers, "deep", "claude-code")).toBe("max");
    expect(tierCliEffort(tiers, "deep", "copilot-cli")).toBeNull();
    expect(tierCliEffort(tiers, "light", "claude-code")).toBeNull();
    // A level only Copilot takes, stored under Claude Code, falls back to the CLI's default.
    const stale = ModelTiers.parse({
      ...EMPTY_MODEL_TIERS,
      deep: { description: null, t3: null, cli: { "claude-code": "opus" }, cliEffort: { "claude-code": "none" } },
    });
    expect(tierCliEffort(stale, "deep", "claude-code")).toBeNull();
  });

  it("names a task's window after the product and the task, in characters wt takes as a name", () => {
    expect(taskWindowName(115)).toBe(`${BRAND.id}-115`);
    expect(isTaskWindowName(taskWindowName(115))).toBe(true);
    // A task a connected machine numbered.
    expect(isTaskWindowName(taskWindowName("E7"))).toBe(true);
    expect(isTaskWindowName(taskWindowName("EN2345"))).toBe(true);
    expect(isTaskWindowName("0")).toBe(false);
    expect(isTaskWindowName("new")).toBe(false);
    expect(isTaskWindowName("a b")).toBe(false);
    expect(isTaskWindowName("x;new-tab")).toBe(false);
  });
});
